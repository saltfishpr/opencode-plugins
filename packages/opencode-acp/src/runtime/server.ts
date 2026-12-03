import type { Plugin } from "@opencode/plugin";
import { AgentConnection, findExecutable } from "./connection.js";
import { EMPTY_CONFIG, isLogLevel, readConfig, sameLaunch, type AgentConfig, type Config } from "../config.js";
import { AcpLocation } from "./location.js";
import { logError, logWarn, setLogLevel } from "../log.js";
import {
  AGENT_ID,
  type AgentInput,
  type AgentStatus,
  type MutationResult,
  type SaveAgentInput,
  type SettingsView,
} from "../rpc.js";

const SETTINGS_KEY = "acp/settings";
const RESERVED_AGENT_ID = "native";

const OK: MutationResult = { status: "ok" };

type Draft = { readonly agent: AgentConfig } | { readonly rejection: MutationResult };

type Availability =
  | {
      readonly phase: "running";
      readonly exited: boolean;
    }
  | {
      readonly phase: "disabled" | "missing" | "discovering" | "failed" | "stopped";
      readonly reason: string;
      readonly exited: boolean;
    };

/**
 * The state one server process shares across locations: the stored settings,
 * the Agent connections and every attached location. It is the only owner of
 * process-wide resources, so tearing down the last location stops them once.
 *
 * Settings reads never wait for writes because `persist` replaces the stored
 * config only after storage accepted it.
 */
export class AcpServer {
  private stored: Config = EMPTY_CONFIG;
  private queue: Promise<void> = Promise.resolve();
  private readonly connections = new Map<string, AgentConnection>();
  private readonly locations = new Set<AcpLocation>();
  private readonly onExit = () => this.closeConnections();

  // --- Location lifecycle ---

  async attach(ctx: Plugin.Context): Promise<AcpLocation> {
    return AcpLocation.open(this, ctx);
  }

  /** Registers a location; the first one loads settings before it starts. */
  async acquire(location: AcpLocation): Promise<void> {
    await this.enqueue(async () => {
      if (this.locations.size === 0) {
        await this.load(location.context);
        process.on("exit", this.onExit);
      }
      this.locations.add(location);
    });
  }

  /** Unregisters a location; the last one releases process-wide state. */
  async release(location: AcpLocation): Promise<void> {
    await this.enqueue(async () => {
      this.locations.delete(location);
      if (this.locations.size !== 0) return;
      process.off("exit", this.onExit);
      this.closeConnections();
    });
  }

  // --- Reads ---

  /** The committed config. Replaced as a whole on every accepted write. */
  get config(): Config {
    return this.stored;
  }

  isAcpProvider(providerID: string): boolean {
    return this.stored.agents.some((agent) => agent.id === providerID && agent.enabled);
  }

  connection(agentID: string): AgentConnection | undefined {
    return this.connections.get(agentID);
  }

  settingsView(): SettingsView {
    return {
      revision: this.stored.revision,
      logLevel: this.stored.logLevel,
      agents: this.stored.agents.map((agent) => {
        const connection = this.connections.get(agent.id);
        const current = this.availability(agent, connection);
        const catalog = connection?.catalog();
        return {
          id: agent.id,
          name: agent.name,
          command: agent.command,
          args: [...agent.args],
          enabled: agent.enabled,
          status: this.settingsStatus(current),
          envKeys: Object.keys(agent.env),
          modelCount: catalog?.models.length ?? 0,
          failure: connection?.catalogFailure() ?? (current.exited ? "exited" : ""),
          modes: [...(catalog?.modes ?? [])],
          // The agent's own startup mode stands in until the user picks one.
          defaultMode: agent.defaultMode || catalog?.defaultMode || "",
        };
      }),
    };
  }

  // --- Settings writes ---

  saveAgent(ctx: Plugin.Context, input: SaveAgentInput): Promise<MutationResult> {
    return this.mutate(input.revision, async () => {
      const previous = this.find(input.agent.id);
      if (input.create && previous !== undefined) return { status: "duplicate", field: "id" };
      if (!input.create && previous === undefined) return { status: "notFound" };

      const draft = this.toAgentConfig(input.agent, previous);
      if ("rejection" in draft) return draft.rejection;

      if (input.create && (await this.providerIDTaken(draft.agent.id))) {
        return { status: "duplicate", field: "id" };
      }
      return this.writeAgent(ctx, draft.agent.id, previous, draft.agent);
    });
  }

  setEnabled(ctx: Plugin.Context, input: { revision: number; id: string; enabled: boolean }): Promise<MutationResult> {
    return this.mutate(input.revision, async () => {
      const agent = this.find(input.id);
      if (agent === undefined) return { status: "notFound" };
      if (agent.enabled === input.enabled) return OK;
      return this.writeAgent(ctx, agent.id, agent, { ...agent, enabled: input.enabled });
    });
  }

  removeAgent(ctx: Plugin.Context, input: { revision: number; id: string }): Promise<MutationResult> {
    return this.mutate(input.revision, async () => {
      const agent = this.find(input.id);
      if (agent === undefined) return { status: "notFound" };
      return this.writeAgent(ctx, input.id, agent, undefined);
    });
  }

  setDefaultMode(
    ctx: Plugin.Context,
    input: { revision: number; id: string; defaultMode: string },
  ): Promise<MutationResult> {
    return this.mutate(input.revision, async () => {
      const agent = this.find(input.id);
      if (agent === undefined) return { status: "notFound" };

      const next = input.defaultMode.trim();
      if (next.includes("\0")) return { status: "invalid" };
      if (next === agent.defaultMode) return OK;
      return this.writeAgent(ctx, agent.id, agent, { ...agent, defaultMode: next });
    });
  }

  updateLogLevel(ctx: Plugin.Context, input: { revision: number; logLevel: string }): Promise<MutationResult> {
    return this.mutate(input.revision, async () => {
      if (!isLogLevel(input.logLevel)) return { status: "invalid" };
      if (input.logLevel === this.stored.logLevel) return OK;

      await this.persist(ctx, { ...this.stored, logLevel: input.logLevel });
      setLogLevel(input.logLevel);
      return OK;
    });
  }

  retryAgent(input: { revision: number; id: string }): Promise<MutationResult> {
    return this.mutate(input.revision, async () => {
      const agent = this.find(input.id);
      if (agent === undefined) return { status: "notFound" };
      if (!agent.enabled) return { status: "conflict" };

      const active = this.connections.get(input.id);
      if (active !== undefined && !active.pause()) return { status: "busy" };

      this.removeConnection(input.id);
      this.addConnection(agent);
      for (const location of this.locations) {
        await location.applyAgent(input.id, agent);
      }
      this.notifyProviderChange();
      return OK;
    });
  }

  // --- Write pipeline ---

  /** Serializes work that must not interleave with a settings write. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  /**
   * Applies one accepted write under the queue. Expected failures are returned,
   * so anything caught here is a bug or a storage failure and is logged as one.
   */
  private mutate(revision: number, operation: () => Promise<MutationResult>): Promise<MutationResult> {
    return this.enqueue(async () => {
      if (revision !== this.stored.revision) return { status: "conflict" };
      try {
        return await operation();
      } catch (error) {
        logError("acp", `Could not update settings: ${message(error)}`);
        return { status: "saveFailed" };
      }
    });
  }

  /**
   * Validates one submitted agent against the stored config. Null env values keep
   * the secret already on the server; omitted mode keeps the stored mode.
   */
  private toAgentConfig(input: AgentInput, previous: AgentConfig | undefined): Draft {
    if (!AGENT_ID.test(input.id) || input.id === RESERVED_AGENT_ID) {
      return { rejection: { status: "invalid", field: "id" } };
    }
    if (!input.name.trim() || input.name.includes("\0")) {
      return { rejection: { status: "invalid", field: "name" } };
    }

    const command = input.command.trim();
    if (!command || command.includes("\0")) {
      return { rejection: { status: "invalid", field: "command" } };
    }
    if (input.args.some((arg) => arg.includes("\0"))) {
      return { rejection: { status: "invalid", field: "args" } };
    }

    const env: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(input.env)) {
      if (!key || value?.includes("\0")) return { rejection: { status: "invalid", field: "env" } };
      if (value !== null) {
        env[key] = value;
        continue;
      }

      const saved = previous?.env[key];
      if (typeof saved !== "string") return { rejection: { status: "invalid", field: "env" } };
      env[key] = saved;
    }

    return {
      agent: {
        ...input,
        name: input.name.trim(),
        command,
        env,
        defaultMode: input.defaultMode ?? previous?.defaultMode ?? "",
        enabled: previous?.enabled ?? true,
      },
    };
  }

  private find(id: string): AgentConfig | undefined {
    return this.stored.agents.find((agent) => agent.id === id);
  }

  /** An ID held by another provider cannot be reused as this ACP provider. */
  private async providerIDTaken(id: string): Promise<boolean> {
    for (const location of this.locations) {
      const { data } = await location.context.provider.list();
      if (data.some((provider) => provider.id === id)) return true;
    }
    return false;
  }

  /** Persists the new agent list, then moves running connections and locations to match it. */
  private async writeAgent(
    ctx: Plugin.Context,
    id: string,
    previous: AgentConfig | undefined,
    next: AgentConfig | undefined,
  ): Promise<MutationResult> {
    const active = this.connections.get(id);
    const launchChanged = previous !== undefined && next !== undefined && !sameLaunch(previous, next);
    const restart = launchChanged || previous?.enabled !== next?.enabled;
    if (restart && active !== undefined && !active.pause()) return { status: "busy" };

    try {
      const agents = this.stored.agents.flatMap((agent) =>
        agent.id === id ? (next === undefined ? [] : [next]) : [agent],
      );
      if (previous === undefined && next !== undefined) agents.push(next);
      await this.persist(ctx, { ...this.stored, agents });
    } catch (error) {
      if (active !== undefined) active.resume();
      throw error;
    }

    if (restart) {
      this.removeConnection(id);
      if (next?.enabled) this.addConnection(next);
    } else if (next !== undefined) {
      active?.updateAgent(next);
    }

    for (const location of this.locations) {
      await location.applyAgent(id, next);
    }
    this.notifyProviderChange();
    return OK;
  }

  private async persist(ctx: Plugin.Context, value: Config): Promise<void> {
    const next = { ...value, revision: this.stored.revision + 1 };
    await ctx.storage.set(SETTINGS_KEY, {
      ...next,
      agents: next.agents.map((agent) => ({ ...agent, args: [...agent.args], env: { ...agent.env } })),
    });
    this.stored = next;
  }

  /** Reads stored settings and starts every enabled agent. */
  private async load(ctx: Plugin.Context): Promise<void> {
    this.stored = readConfig(await ctx.storage.get(SETTINGS_KEY));
    setLogLevel(this.stored.logLevel);
    for (const agent of this.stored.agents) {
      if (agent.enabled) this.addConnection(agent);
    }
  }

  // --- Settings view ---

  /**
   * One view of whether an agent can take work, so the settings page, the session
   * list and the import flow do not each re-derive it.
   */
  private availability(agent: AgentConfig, connection: AgentConnection | undefined): Availability {
    if (!agent.enabled) return { phase: "disabled", reason: "disabled", exited: false };
    if (connection === undefined) return { phase: "missing", reason: "notRunning", exited: false };

    const client = connection.current;
    const exited = client?.state === "exited";
    if (client === undefined || client.state !== "ready") {
      return { phase: "stopped", reason: exited ? "exited" : "notRunning", exited };
    }

    switch (connection.catalogStatus()) {
      case "ready":
        return { phase: "running", exited };
      case "discovering":
        return { phase: "discovering", reason: "discovering", exited };
      case "failed":
        return { phase: "failed", reason: connection.catalogFailure() ?? "failed", exited };
    }
  }

  /** One projection of `Availability` for the settings page. */
  private settingsStatus(current: Availability): AgentStatus {
    switch (current.phase) {
      case "running":
        return "ready";
      case "stopped":
        return current.exited ? "failed" : "missing";
      case "disabled":
      case "missing":
      case "discovering":
      case "failed":
        return current.phase;
    }
  }

  // --- Connections ---

  private addConnection(agent: AgentConfig): AgentConnection | undefined {
    if (!agent.enabled) return undefined;
    const executable = findExecutable(agent);
    if (executable === undefined) return undefined;

    this.removeConnection(agent.id);
    const connection = new AgentConnection(agent, executable, {
      onChange: () => this.notifyProviderChange(),
    });
    this.connections.set(agent.id, connection);
    void connection.ensureCatalog();
    return connection;
  }

  private removeConnection(agentID: string): void {
    const connection = this.connections.get(agentID);
    this.connections.delete(agentID);
    connection?.close();
  }

  private closeConnections(): void {
    for (const connection of this.connections.values()) connection.close();
    this.connections.clear();
  }

  private notifyProviderChange(): void {
    for (const location of this.locations) {
      void location.context.provider
        .reload()
        .catch((error: unknown) => logWarn("acp", `could not reload providers: ${message(error)}`));
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
