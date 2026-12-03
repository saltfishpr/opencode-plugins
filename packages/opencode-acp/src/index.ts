import { Plugin } from "@opencode/plugin";
import { AgentManager, clearCatalog } from "./agents.js";
import {
  EMPTY_CONFIG,
  PLUGIN_ID,
  isLogLevel,
  readConfig,
  sameLaunch,
  type AgentConfig,
  type Config,
} from "./config.js";
import { SessionService, SessionTitles } from "./sessions.js";
import { delay } from "./async.js";
import { ElicitationBroker } from "./interaction/elicitation.js";
import { PermissionBroker } from "./interaction/permission.js";
import { logError, logWarn, setLogLevel } from "./log.js";
import { PACKAGE, registerProviders } from "./provider.js";
import { createProviderGuard, type ProviderGuard } from "./provider-guard.js";
import { NATIVE_PROVIDER } from "./provider-policy.js";
import { AcpRpc, AGENT_ID, type MutationResult } from "./rpc.js";
import { AcpTaskManager } from "./tasks.js";
import { registerTools } from "./tools.js";

const SETTINGS_KEY = "acp/settings";
const stateKey = Symbol.for("opencode-acp/server-state/v4");

interface ServerState {
  readonly locations: Map<Plugin.Context, ReadonlySet<string>>;
  readonly agents: AgentManager;
  readonly tasks: AcpTaskManager;
  /** Shared across locations so an imported title follows the session. */
  readonly titles: SessionTitles;
  readonly onExit: () => void;
  config: Config;
  queue: Promise<void>;
}

// OpenCode can evaluate a separate copy of the plugin module for each location.
const scope = globalThis as typeof globalThis & { [stateKey]?: ServerState };
const state: ServerState = (scope[stateKey] ??= createState());

function createState(): ServerState {
  const agents = new AgentManager({ onProviderChange: () => void reloadProviders() });
  const tasks = new AcpTaskManager(agents);
  return {
    locations: new Map(),
    agents,
    tasks,
    titles: new SessionTitles(),
    onExit: () => {
      tasks.close();
      agents.stopAll();
    },
    config: EMPTY_CONFIG,
    queue: Promise.resolve(),
  };
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const permissions = new PermissionBroker(ctx);
    const elicitations = new ElicitationBroker();
    const sessions = new SessionService(state.agents, state.titles);
    const titleSync = new AbortController();
    const lifecycle = new AbortController();
    const providerGuard = createProviderGuard(ctx, {
      isAcpProvider: (providerID) => state.config.agents.some((agent) => agent.id === providerID && agent.enabled),
      defaultModel: (providerID) => {
        const catalog = state.agents.get(providerID)?.catalog;
        const id = catalog?.defaultModel ?? catalog?.models[0]?.id;
        return id === undefined ? undefined : { providerID, id };
      },
    });

    const { registrations: providerRegistrations, occupied } = await registerProviders(ctx, {
      agents: state.agents,
      titles: state.titles,
      preparePrompt: (sessionID) => providerGuard.prompt(sessionID),
      requestPermission: (params, turn) => permissions.request(params, turn),
      requestElicitation: (params, turn) => elicitations.request(params, turn),
    });

    const toolRegistrations = await registerTools(ctx, {
      agents: state.agents,
      tasks: state.tasks,
      getConfig: () => state.config,
      interactions: {
        requestPermission: (params, turn) => permissions.request(params, turn),
        requestElicitation: (params, turn) => elicitations.request(params, turn),
      },
    });
    const registrations = [...providerRegistrations, ...toolRegistrations];

    try {
      await enqueue(async () => {
        if (state.locations.size === 0) {
          state.config = readConfig(await ctx.storage.get(SETTINGS_KEY));
          setLogLevel(state.config.logLevel);
          process.on("exit", state.onExit);
          for (const agent of state.config.agents) await state.agents.startAgent(ctx, agent);
        }
        state.locations.set(ctx, occupied);
        await reloadProviders([ctx]);
      });
    } catch (error) {
      elicitations.close();
      permissions.close();
      await Promise.allSettled(registrations.map((registration) => registration.dispose()));
      throw error;
    }

    const rpc = await ctx.rpc.register(AcpRpc, {
      async settings() {
        return enqueue(async () => state.agents.settingsView(state.config));
      },
      saveAgent({ revision, create, agent }) {
        return mutate(revision, async () => {
          const previous = state.config.agents.find((item) => item.id === agent.id);
          if (create && previous !== undefined) return { status: "duplicate", field: "id" };
          if (!create && previous === undefined) return { status: "notFound" };
          if (!AGENT_ID.test(agent.id) || agent.id === NATIVE_PROVIDER) return { status: "invalid", field: "id" };
          if (!agent.name.trim() || agent.name.includes("\0")) return { status: "invalid", field: "name" };
          const command = agent.command.trim();
          if (!command || command.includes("\0")) return { status: "invalid", field: "command" };
          if (agent.args.some((arg) => arg.includes("\0"))) return { status: "invalid", field: "args" };
          if (create) {
            for (const [location, occupied] of state.locations) {
              const { data } = await location.provider.list();
              if (
                occupied.has(agent.id) ||
                data.some((provider) => provider.id === agent.id && provider.package !== PACKAGE)
              ) {
                return { status: "duplicate", field: "id" };
              }
            }
          }
          const env: Record<string, string> = Object.create(null);
          for (const [key, value] of Object.entries(agent.env)) {
            if (!key || value?.includes("\0")) return { status: "invalid", field: "env" };
            if (value !== null) env[key] = value;
            else {
              const saved = previous?.env[key];
              if (typeof saved !== "string") return { status: "invalid", field: "env" };
              env[key] = saved;
            }
          }
          const next = {
            ...agent,
            name: agent.name.trim(),
            command,
            env,
            defaultMode: agent.defaultMode ?? previous?.defaultMode ?? "",
          };
          return saveAgent(ctx, agent.id, previous, {
            ...next,
            enabled: previous?.enabled ?? true,
          });
        });
      },
      setEnabled({ revision, id, enabled }) {
        return mutate(revision, async () => {
          const agent = state.config.agents.find((item) => item.id === id);
          if (agent === undefined) return { status: "notFound" };
          if (agent.enabled === enabled) return { status: "ok" };
          return saveAgent(ctx, id, agent, { ...agent, enabled });
        });
      },
      removeAgent({ revision, id }) {
        return mutate(revision, async () => {
          const agent = state.config.agents.find((item) => item.id === id);
          if (agent === undefined) return { status: "notFound" };
          return saveAgent(ctx, id, agent, undefined);
        });
      },
      retryAgent({ revision, id }) {
        return mutate(revision, async () => {
          const agent = state.config.agents.find((item) => item.id === id);
          if (agent === undefined) return { status: "notFound" };
          if (!agent.enabled) return { status: "conflict" };
          const active = state.agents.get(id);
          if (active?.status === "discovering") return { status: "ok" };
          if (active !== undefined && !state.agents.pause(id)) return { status: "busy" };
          state.agents.stopAgent(id);
          await state.agents.startAgent(ctx, agent);
          await reloadProviders();
          return { status: "ok" };
        });
      },
      setLogLevel({ revision, logLevel }) {
        return mutate(revision, async () => {
          if (!isLogLevel(logLevel)) return { status: "invalid" };
          if (logLevel !== state.config.logLevel) {
            await persist(ctx, { ...state.config, logLevel });
            setLogLevel(logLevel);
          }
          return { status: "ok" };
        });
      },
      setDefaultMode({ revision, id, defaultMode }) {
        return mutate(revision, async () => {
          const agent = state.config.agents.find((item) => item.id === id);
          if (agent === undefined) return { status: "notFound" };
          const next = defaultMode.trim();
          if (next.includes("\0")) return { status: "invalid" };
          if (next === agent.defaultMode) return { status: "ok" };
          return saveAgent(ctx, id, agent, { ...agent, defaultMode: next });
        });
      },
      listAgents() {
        return Promise.resolve(sessions.listAgents(state.config));
      },
      listSessions(input) {
        return sessions.listSessions(state.config, input);
      },
      sessionMeta(input) {
        return sessions.sessionMeta(ctx, state.config, input);
      },
      rebuildSession(input) {
        return sessions.rebuildSession(ctx, state.config, input);
      },
      deleteSession(input) {
        return sessions.deleteSession(state.config, input);
      },
      sessionState(input) {
        return sessions.sessionState(ctx, state.config, input);
      },
      setSessionOption(input) {
        return sessions.setSessionOption(ctx, state.config, input);
      },
      runCommand(input) {
        return sessions.runCommand(ctx, state.config, input);
      },
      settleElicitation({ requestID, formID, action, content }) {
        const settled = elicitations.settleRequest(requestID, formID, action, content);
        return Promise.resolve<MutationResult>({ status: settled ? "ok" : "notFound" });
      },
      pendingElicitations({ sessionID }) {
        return Promise.resolve({ requests: elicitations.pendingRequests(sessionID) });
      },
      listTasks({ sessionID }) {
        return Promise.resolve({ tasks: state.tasks.list(sessionID) });
      },
      getTask({ sessionID, taskID }) {
        const task = state.tasks.get(sessionID, taskID);
        return Promise.resolve(task === undefined ? {} : { task });
      },
      cancelTask({ sessionID, taskID }) {
        const cancelled = state.tasks.cancel(sessionID, taskID);
        return Promise.resolve<MutationResult>({ status: cancelled ? "ok" : "notFound" });
      },
    });

    const unsubscribeTasks = state.tasks.subscribe((event) => {
      void rpc.events
        .emit("taskUpdated", event)
        .catch((error: unknown) => logWarn("acp", `could not publish task update: ${message(error)}`));
    });

    elicitations.attach({
      request(view) {
        void rpc.events
          .emit("elicitation", view)
          .catch((error: unknown) => logWarn("acp", `could not publish an elicitation: ${message(error)}`));
      },
      cancelled(event) {
        return rpc.events
          .emit("elicitationCancelled", event)
          .catch((error: unknown) => logWarn("acp", `could not cancel an elicitation: ${message(error)}`));
      },
    });

    void sessions.watchTitles(ctx, titleSync.signal);
    void watchLifecycle(ctx, permissions, elicitations, providerGuard, state.tasks, lifecycle.signal);

    return async () => {
      titleSync.abort();
      lifecycle.abort();
      unsubscribeTasks();
      // Publish cancellations before the RPC channel goes away.
      elicitations.close();
      await rpc.dispose();
      await enqueue(async () => {
        state.locations.delete(ctx);
        if (state.locations.size === 0) {
          process.off("exit", state.onExit);
          state.tasks.close();
          state.agents.stopAll();
          state.titles.clear();
        }
      });
      permissions.close();
      await Promise.all(registrations.map((registration) => registration.dispose()));
    };
  },
});

async function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const pending = state.queue.then(operation);
  state.queue = pending.then(
    () => {},
    () => {},
  );
  return pending;
}

function mutate(revision: number, operation: () => Promise<MutationResult>): Promise<MutationResult> {
  return enqueue(async () => {
    if (revision !== state.config.revision) return { status: "conflict" };
    try {
      return await operation();
    } catch (error) {
      logError("acp", `Could not update settings: ${message(error)}`);
      return { status: "saveFailed" };
    }
  });
}

async function persist(ctx: Plugin.Context, value: Config): Promise<void> {
  const next = { ...value, revision: state.config.revision + 1 };
  await ctx.storage.set(SETTINGS_KEY, {
    ...next,
    agents: next.agents.map((agent) => ({ ...agent, args: [...agent.args], env: { ...agent.env } })),
  });
  state.config = next;
}

async function saveAgent(
  ctx: Plugin.Context,
  id: string,
  previous: AgentConfig | undefined,
  next: AgentConfig | undefined,
): Promise<MutationResult> {
  const active = state.agents.get(id);
  const launchChanged = previous !== undefined && next !== undefined && !sameLaunch(previous, next);
  const restart = launchChanged || previous?.enabled !== next?.enabled;
  if (restart && active !== undefined && !state.agents.pause(id)) return { status: "busy" };

  try {
    const agents = state.config.agents.flatMap((agent) =>
      agent.id === id ? (next === undefined ? [] : [next]) : [agent],
    );
    if (previous === undefined && next !== undefined) agents.push(next);
    await persist(ctx, { ...state.config, agents });
  } catch (error) {
    if (active !== undefined) state.agents.resume(id);
    throw error;
  }

  if (restart) {
    state.agents.stopAgent(id);
    if (next !== undefined) await state.agents.startAgent(ctx, next);
  } else if (active !== undefined && next !== undefined) {
    active.agent = next;
  }
  if (next === undefined) await clearCatalog(ctx.storage, id);
  await reloadProviders();
  return { status: "ok" };
}

async function reloadProviders(targets: Iterable<Plugin.Context> = state.locations.keys()): Promise<void> {
  await Promise.all(
    [...targets].map((ctx) =>
      ctx.provider.reload().catch((error: unknown) => {
        logError("acp", `Could not refresh providers: ${message(error)}`);
      }),
    ),
  );
}

async function watchLifecycle(
  ctx: Plugin.Context,
  permissions: PermissionBroker,
  elicitations: ElicitationBroker,
  providerGuard: ProviderGuard,
  tasks: AcpTaskManager,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const events = ctx.event.subscribe({
        types: ["form.replied", "form.cancelled", "session.created", "session.deleted", "session.model.selected"],
        signal,
      });
      for await (const event of events) {
        if (event.type === "session.created") {
          providerGuard.created({
            sessionID: event.data.sessionID,
            model: event.data.model,
            metadata: event.data.metadata,
          });
          continue;
        }
        if (event.type === "session.model.selected") {
          providerGuard.selected({
            sessionID: event.data.sessionID,
            model: event.data.model,
            previous: event.data.previous,
          });
          continue;
        }
        if (event.type === "session.deleted") {
          tasks.cancelSession(event.data.sessionID);
          permissions.cancelSession(event.data.sessionID);
          elicitations.cancelSession(event.data.sessionID);
          providerGuard.clear(event.data.sessionID);
          continue;
        }
        if (event.type === "form.replied") {
          elicitations.settleForm(event.data.id, "accept", event.data.answer);
          continue;
        }
        if (event.type === "form.cancelled") elicitations.settleForm(event.data.id, "cancel");
      }
    } catch (error) {
      if (signal.aborted) return;
      logWarn("acp", `form event stream stopped: ${message(error)}`);
    }
    if (signal.aborted) return;
    await delay(1_000);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
