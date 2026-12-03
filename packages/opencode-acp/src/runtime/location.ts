import type { Plugin } from "@opencode/plugin";
import type { AgentConnection } from "./connection.js";
import type { SessionSnapshot } from "../acp/index.js";
import type { AgentConfig } from "../config.js";
import { EventSubscription } from "./event.js";
import { ElicitationBroker } from "../interaction/elicitation.js";
import { PermissionBroker } from "../interaction/permission.js";
import { logWarn } from "../log.js";
import { AcpRpc, type MutationResult, type SessionOptionView, type SessionStateView } from "../rpc.js";
import { registerProviders, type Disposable } from "./provider.js";
import { readBinding, updateBinding, forgetBinding } from "./session-binding.js";
import { AcpSessionRuntime, liveSession } from "./session-runtime.js";
import type { AcpServer } from "./server.js";

/**
 * Every resource that belongs to one OpenCode location: its session runtimes,
 * brokers, event stream and RPC channel. `dispose` is the only teardown path, so
 * a failed attach and a normal unload unwind identically.
 */
export class AcpLocation {
  private readonly runtimes = new Map<string, AcpSessionRuntime>();
  private readonly permissions: PermissionBroker;
  private readonly elicitations = new ElicitationBroker();
  private readonly events: EventSubscription;
  private readonly registrations: Disposable[] = [];
  private disposeRpc: (() => Promise<void>) | undefined;
  private disposed = false;

  constructor(
    private readonly host: AcpServer,
    private readonly ctx: Plugin.Context,
  ) {
    this.permissions = new PermissionBroker(ctx);
    this.events = new EventSubscription(ctx);
  }

  /**
   * Creates and starts a location. Any failure unwinds through `dispose`, so
   * callers never observe a partially started location.
   */
  static async open(host: AcpServer, ctx: Plugin.Context): Promise<AcpLocation> {
    const location = new AcpLocation(host, ctx);
    try {
      await location.start();
    } catch (error) {
      await location.dispose();
      throw error;
    }
    return location;
  }

  get context(): Plugin.Context {
    return this.ctx;
  }

  /**
   * Drops session runtimes whose connection no longer matches the stored agent.
   * A disabled or removed agent has no connection, so every runtime is dropped.
   */
  async applyAgent(agentID: string, agent: AgentConfig | undefined): Promise<void> {
    if (this.disposed) return;
    const connection = agent?.enabled === true ? this.host.connection(agentID) : undefined;
    await this.dropRuntimes(agentID, connection);
  }

  private async start(): Promise<void> {
    await this.host.acquire(this);

    this.registrations.push(
      ...(await registerProviders(
        this.ctx,
        {
          server: this.host,
          directory: this.ctx.location.directory,
          connection: (agentID) => this.host.connection(agentID),
          runtime: (sessionID, agentID) => this.runtime(sessionID, agentID),
        },
        {
          requestPermission: (params, turn) => this.permissions.request(params, turn),
          requestElicitation: (params, turn) => this.elicitations.request(params, turn),
        },
      )),
    );

    const rpc = await this.ctx.rpc.register(AcpRpc, {
      settings: () => Promise.resolve(this.host.settingsView()),
      saveAgent: (input) => this.host.saveAgent(this.ctx, input),
      setEnabled: (input) => this.host.setEnabled(this.ctx, input),
      removeAgent: (input) => this.host.removeAgent(this.ctx, input),
      retryAgent: (input) => this.host.retryAgent(input),
      setLogLevel: (input) => this.host.updateLogLevel(this.ctx, input),
      setDefaultMode: (input) => this.host.setDefaultMode(this.ctx, input),
      settleElicitation: ({ requestID, formID, action, content }) => {
        const settled = this.elicitations.settleRequest(requestID, formID, action, content);
        return Promise.resolve<MutationResult>({ status: settled ? "ok" : "notFound" });
      },
      pendingElicitations: ({ sessionID }) =>
        Promise.resolve({ requests: this.elicitations.pendingRequests(sessionID) }),
      ensureSession: ({ sessionID }) => this.sessionState(sessionID, true),
      sessionState: ({ sessionID }) => this.sessionState(sessionID, false),
      setSessionOption: ({ sessionID, configID, value }) => this.setSessionOption(sessionID, configID, value),
    });
    this.disposeRpc = () => rpc.dispose();

    this.elicitations.setEmitter({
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

    this.events.on("permission.asked", ({ data }) => {
      this.permissions.asked(data.id, data.metadata?.["acpRequest"]);
    });
    this.events.on("permission.replied", ({ data }) => {
      this.permissions.replied(data.requestID, data.reply);
    });
    this.events.on("session.deleted", ({ data }) => {
      this.permissions.cancelSession(data.sessionID);
      forgetBinding(data.sessionID);
      void this.dropRuntime(data.sessionID);
    });
    this.events.on("session.forked", ({ data }) => {
      void this.markForkReadonly(data.parentID, data.sessionID);
    });
    this.events.on("session.deleted", ({ data }) => {
      this.elicitations.cancelSession(data.sessionID);
    });
    this.events.on("form.replied", ({ data }) => {
      this.elicitations.settleForm(data.id, "accept", data.answer);
    });
    this.events.on("form.cancelled", ({ data }) => {
      this.elicitations.settleForm(data.id, "cancel");
    });
    this.events.start();
  }

  private runtime(sessionID: string, agentID: string): AcpSessionRuntime | undefined {
    if (this.disposed) return undefined;
    const existing = this.runtimes.get(sessionID);
    if (existing?.agentID === agentID) return existing;
    if (existing !== undefined) {
      this.runtimes.delete(sessionID);
      void existing.dispose();
    }

    const connection = this.host.connection(agentID);
    if (connection === undefined || connection.isClosed) return undefined;

    const runtime = new AcpSessionRuntime(this.ctx, sessionID, this.ctx.location.directory, connection);
    this.runtimes.set(sessionID, runtime);
    return runtime;
  }

  private async dropRuntimes(agentID: string, keep: AgentConnection | undefined): Promise<void> {
    const matching = [...this.runtimes.entries()].filter(
      ([, runtime]) => runtime.agentID === agentID && runtime.connection !== keep,
    );
    for (const [sessionID, runtime] of matching) {
      this.runtimes.delete(sessionID);
      await runtime.dispose().catch(() => {});
    }
  }

  private async dropRuntime(sessionID: string): Promise<void> {
    const runtime = this.runtimes.get(sessionID);
    if (runtime === undefined) return;
    this.runtimes.delete(sessionID);
    await runtime.dispose().catch(() => {});
  }

  /**
   * A fork inherits the parent's binding when the host copies metadata. Mark
   * the child as owned by itself so restore refuses to share the ACP session;
   * a supported ACP fork can replace this marker with a real child binding.
   */
  private async markForkReadonly(parentID: string, childID: string): Promise<void> {
    const parent = await readBinding(this.ctx, parentID);
    if (parent === undefined) return;
    await updateBinding(this.ctx, childID, { ...parent, owner: childID, turn: "interrupted" }).catch(() => {});
  }

  private async sessionState(sessionID: string, ensure: boolean): Promise<SessionStateView> {
    const binding = await readBinding(this.ctx, sessionID);
    const info = await this.ctx.session.get({ sessionID });
    const agentID =
      binding?.agent ?? (info.model?.providerID === undefined ? undefined : String(info.model.providerID));
    const agent = agentID === undefined ? undefined : this.host.config.agents.find((item) => item.id === agentID);
    if (agentID === undefined || agent === undefined) {
      return { sessionID, status: "unbound", options: [] };
    }

    const base = {
      sessionID,
      agentID,
      agentName: agent.name,
      ...(binding === undefined ? {} : { acpSessionID: binding.session, cwd: binding.cwd }),
    };
    if (!agent.enabled) return { ...base, status: "unavailable", reason: "disabled", options: [] };
    if (binding === undefined) return { ...base, status: "unbound", options: [] };
    if (binding.owner !== sessionID) return { ...base, status: "readonly", reason: "identity", options: [] };
    if (binding.cwd !== this.ctx.location.directory)
      return { ...base, status: "readonly", reason: "directory", options: [] };

    const connection = this.host.connection(agentID);
    if (connection === undefined) return { ...base, status: "readonly", reason: "unavailable", options: [] };
    if (binding.launch !== connection.launchFingerprint)
      return { ...base, status: "readonly", reason: "identity", options: [] };

    const runtime = this.runtimes.get(sessionID);
    let live =
      runtime?.live(binding) ??
      (connection.current === undefined ? undefined : liveSession(connection.current, binding));
    if (ensure && live === undefined) {
      const created = this.runtime(sessionID, agentID);
      if (created === undefined) return { ...base, status: "readonly", reason: "unavailable", options: [] };
      const restored = await created.ensureSession();
      if (restored.status === "readonly") {
        return { ...base, status: "readonly", reason: restored.reason, options: [] };
      }
      if (restored.status === "unbound") return { ...base, status: "unbound", options: [] };
      live = created.acpSession ?? restored.session;
    }
    if (live === undefined) {
      return { ...base, status: binding.turn === "running" ? "incomplete" : "connecting", options: [] };
    }
    return { ...base, status: "ready", options: optionsOf(live.getSnapshot()) };
  }

  private async setSessionOption(
    sessionID: string,
    configID: string,
    value: string | boolean,
  ): Promise<SessionStateView> {
    const binding = await readBinding(this.ctx, sessionID);
    if (binding === undefined) return this.sessionState(sessionID, false);

    const runtime = this.runtime(sessionID, binding.agent);
    if (runtime === undefined) return this.sessionState(sessionID, false);

    let live = runtime.live(binding);
    if (live === undefined) {
      const restored = await runtime.ensureSession();
      if (restored.status !== "ready") return this.sessionState(sessionID, false);
      live = restored.session;
    }

    if (configID === "__mode") {
      if (typeof value !== "string") return this.sessionState(sessionID, false);
      await live.setMode(value).catch(() => {});
      await updateBinding(this.ctx, sessionID, { mode: value }).catch(() => {});
    } else {
      await live.setConfigOption(configID, value).catch(() => {});
    }
    return this.sessionState(sessionID, false);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    await this.events.dispose();

    for (const runtime of this.runtimes.values()) {
      await runtime.dispose().catch(() => {});
    }
    this.runtimes.clear();

    // Publish cancellations before the RPC channel goes away.
    this.elicitations.close();
    await this.disposeRpc?.();
    for (const registration of this.registrations.splice(0)) {
      await registration.dispose().catch(() => {});
    }
    await this.host.release(this);
    this.permissions.close();
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function optionsOf(snapshot: SessionSnapshot): SessionOptionView[] {
  const options: SessionOptionView[] = [];
  for (const option of snapshot.configOptions) {
    if (
      option.id === "model" ||
      option.category === "model" ||
      option.id === "thought_level" ||
      option.category === "thought_level"
    ) {
      continue;
    }
    if (option.type === "select") {
      options.push({
        id: option.id,
        name: option.name,
        ...(option.description === null ? {} : { description: option.description }),
        ...(option.category === null ? {} : { category: option.category }),
        type: "select",
        current: option.currentValue,
        values: option.options.map((item) => ({
          value: item.value,
          name: item.name,
          ...(item.description === null ? {} : { description: item.description }),
        })),
      });
      continue;
    }
    options.push({
      id: option.id,
      name: option.name,
      ...(option.description === null ? {} : { description: option.description }),
      ...(option.category === null ? {} : { category: option.category }),
      type: "boolean",
      current: option.currentValue,
    });
  }

  if (!snapshot.hasConfigOptions && snapshot.modes !== null) {
    options.push({
      id: "__mode",
      name: "Mode",
      type: "select",
      current: snapshot.mode ?? snapshot.modes.currentModeId,
      values: snapshot.modes.availableModes.map((mode) => ({ value: mode.id, name: mode.name })),
    });
  }
  return options;
}
