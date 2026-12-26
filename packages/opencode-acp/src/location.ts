import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";

import { delay, untilAbort } from "./async.js";
import { logDebug, logWarn } from "./log.js";
import { AcpRpc } from "./rpc.js";
import { createDefaultAdapterRegistry } from "./runtime/adapters/index.js";
import { AgentCatalogService, sanitizeProbeError } from "./runtime/catalog.js";
import { AcpClientPool } from "./runtime/client-pool.js";
import { PermissionBridge } from "./runtime/permission-bridge.js";
import { ACP_TASKS_INSTRUCTION_KEY, TaskManager } from "./runtime/task-manager.js";
import { TaskStore } from "./runtime/task-store.js";
import { registerAcpTools } from "./runtime/tools.js";
import type { AcpServer } from "./server.js";

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 10_000;

export type SessionKind = "primary" | "subagent" | "unknown";

/**
 * Returns true only when the event carries an explicit location that differs
 * from the current location. Host events emitted outside a location fiber
 * (such as `permission.asked` and `session.deleted`)
 * arrive with `event.location === undefined` and must not be dropped here.
 */
function isOtherLocation(
  eventLocation: { readonly directory: string; readonly workspaceID?: string } | undefined,
  currentLocation: { readonly directory: string; readonly workspaceID?: string },
): boolean {
  if (eventLocation === undefined) {
    return false;
  }
  if (eventLocation.directory !== currentLocation.directory) {
    return true;
  }
  if (
    eventLocation.workspaceID !== undefined &&
    currentLocation.workspaceID !== undefined &&
    eventLocation.workspaceID !== currentLocation.workspaceID
  ) {
    return true;
  }
  return false;
}

/** A location's ACP runtime, RPC registration, tools, and host event subscription. */
export class AcpLocation {
  private readonly abortController = new AbortController();
  private acquired = false;
  private disposal?: Promise<void>;
  private registration?: RpcRegistration<typeof AcpRpc>;
  private toolRegistration?: Registration;
  private forkHookRegistration?: Registration;
  private pool?: AcpClientPool;
  private catalog?: AgentCatalogService;
  private permissionBridge?: PermissionBridge;
  private taskManager?: TaskManager;
  private unsubscribeConfig?: () => void;
  private eventLoopPromise?: Promise<void>;

  // Temporary instrumentation: remove once we know whether session lookups need caching.
  private sessionKindLookupCount = 0;
  private sessionKindLookupTotalMs = 0;
  private sessionKindLookupFailureCount = 0;

  constructor(
    private readonly host: AcpServer,
    private readonly ctx: Plugin.Context,
  ) {}

  /**
   * Creates and starts a location. Any failure unwinds through `dispose`, so
   * callers never observe a partially started location.
   */
  static async open(host: AcpServer, ctx: Plugin.Context): Promise<AcpLocation> {
    const location = new AcpLocation(host, ctx);
    try {
      await location.start();
    } catch (error) {
      await location.dispose().catch((cleanupError: unknown) => {
        logWarn("acp", `could not roll back ACP location: ${cleanupError}`);
      });
      throw error;
    }
    return location;
  }

  get context(): Plugin.Context {
    return this.ctx;
  }

  private readonly getSessionKind = async (sessionID: string): Promise<SessionKind> => {
    let kind: SessionKind;
    let failure: unknown;
    const start = performance.now();
    try {
      const session = await this.ctx.session.get({ sessionID });
      kind = session.parentID !== undefined ? "subagent" : "primary";
    } catch (error) {
      kind = "unknown";
      failure = error;
    }

    const elapsedMs = performance.now() - start;
    this.sessionKindLookupCount++;
    this.sessionKindLookupTotalMs += elapsedMs;
    if (kind === "unknown") {
      this.sessionKindLookupFailureCount++;
      logWarn("acp", `could not determine session kind for "${sessionID}": ${failure}`);
    }
    const averageMs = this.sessionKindLookupTotalMs / this.sessionKindLookupCount;
    logDebug(
      "acp",
      `getSessionKind kind=${kind} duration=${elapsedMs.toFixed(2)}ms calls=${this.sessionKindLookupCount} avg=${averageMs.toFixed(2)}ms failures=${this.sessionKindLookupFailureCount}`,
    );
    return kind;
  };

  private async start(): Promise<void> {
    await this.host.acquire(this);
    this.acquired = true;

    const cwd = this.ctx.location.directory;
    const pool = new AcpClientPool(cwd);
    const catalog = new AgentCatalogService(cwd, pool);
    const permissionBridge = new PermissionBridge(this.ctx);
    const adapters = createDefaultAdapterRegistry();

    let taskManager!: TaskManager;
    const store = new TaskStore(this.ctx, (taskId) => taskManager.isTaskActiveInProcess(taskId));
    taskManager = new TaskManager({
      ctx: this.ctx,
      pool,
      permissionBridge,
      store,
      getSessionKind: this.getSessionKind,
      getAgent: (id) => this.host.getAgent(this.ctx, id),
      getAgents: () => this.host.getAgents(this.ctx),
      adapters,
    });

    this.pool = pool;
    this.catalog = catalog;
    this.permissionBridge = permissionBridge;
    this.taskManager = taskManager;

    this.unsubscribeConfig = this.host.onConfigChanged((config) => {
      catalog.invalidateForConfig(config.agents);
      pool.handleConfigChanged(config.agents);
    });

    this.registration = await this.ctx.rpc.register(AcpRpc, {
      getSettings: () => this.host.settings(this.ctx),
      saveAgent: ({ revision, create, agent }) => this.host.saveAgent(this.ctx, revision, create, agent),
      removeAgent: ({ revision, id }) => this.host.removeAgent(this.ctx, revision, id),
      setEnabled: ({ revision, id, enabled }) => this.host.setEnabled(this.ctx, revision, id, enabled),
      setLogLevel: ({ revision, logLevel }) => this.host.setLogLevel(this.ctx, revision, logLevel),
      listTasks: ({ sessionId }) => taskManager.listTasks(sessionId),
      getTaskTimeline: ({ sessionId, taskId }) => taskManager.getTaskTimeline(sessionId, taskId),
      stopTask: ({ sessionId, taskId }) => taskManager.stopTask(sessionId, taskId),
      probeAgent: async ({ id, refresh }, callCtx) => {
        const agent = await this.host.getAgent(this.ctx, id);
        if (agent === undefined) {
          return { status: "notFound", agentId: id };
        }
        if (!agent.enabled) {
          return { status: "disabled", agentId: id };
        }
        if (callCtx.signal.aborted) {
          throw callCtx.signal.reason ?? new Error("RPC call aborted");
        }

        const abortWait = untilAbort(callCtx.signal);
        try {
          const result = await Promise.race([
            catalog.probe(agent, { refresh, includeThinkingLevels: false, useErrorCache: true }),
            abortWait.promise.then(() => {
              throw callCtx.signal.reason ?? new Error("RPC call aborted");
            }),
          ]);
          if (result.error !== undefined) {
            return {
              status: "error",
              agentId: agent.id,
              probedAt: result.probedAt,
              error: sanitizeProbeError(result.error, agent),
            };
          }
          return {
            status: "ok",
            agentId: agent.id,
            probedAt: result.probedAt,
            models: result.models.map((m) => ({ id: m.id, name: m.name })),
            defaultModel: result.defaultModel,
            agentInfo: result.agentInfo,
          };
        } finally {
          abortWait.dispose();
        }
      },
    });
    taskManager.setEventEmitter(this.registration.events);

    this.toolRegistration = await registerAcpTools(this.ctx, {
      getSessionKind: this.getSessionKind,
      getAgents: () => this.host.getAgents(this.ctx),
      catalog,
      taskManager,
    });

    // Clear inherited ACP task context on forked sessions since task IDs are scoped to the parent session.
    this.forkHookRegistration = await this.ctx.session.hook("fork", async ({ sessionID }) => {
      this.taskManager?.handleSessionForked(sessionID);
      await this.ctx.session.instructions.entry.remove({ sessionID, key: ACP_TASKS_INSTRUCTION_KEY }).catch(() => {});
    });

    this.eventLoopPromise = this.runEventLoop(this.abortController.signal);
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    let complete!: (result: Promise<void>) => void;
    this.disposal = new Promise((resolve) => {
      complete = resolve;
    });
    complete(this.disposeResources());
    return this.disposal;
  }

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = INITIAL_RECONNECT_DELAY_MS;

    while (!signal.aborted) {
      try {
        const stream = this.ctx.event.subscribe({
          types: ["permission.asked", "session.deleted", "session.moved", "session.compaction.ended"],
          signal,
        });

        for await (const event of stream) {
          if (signal.aborted) {
            return;
          }
          backoffMs = INITIAL_RECONNECT_DELAY_MS;

          if (event.type === "session.moved") {
            if (
              !isOtherLocation(event.location, this.ctx.location) ||
              this.taskManager?.hasLocalSession(event.data.sessionID)
            ) {
              this.taskManager?.handleSessionMoved(event.data.sessionID, event.data.location.directory);
            }
            continue;
          }

          if (isOtherLocation(event.location, this.ctx.location)) {
            continue;
          }

          switch (event.type) {
            case "permission.asked":
              this.permissionBridge?.onPermissionAsked(event);
              break;
            case "session.deleted":
              void this.taskManager?.handleSessionDeleted(event.data.sessionID, {
                onlyCurrentLocation: event.location === undefined,
              });
              break;
            case "session.compaction.ended":
              this.taskManager?.markTaskContextStale(event.data.sessionID);
              break;
          }
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        logWarn("acp", `host event stream disconnected; retrying in ${backoffMs}ms: ${error}`);
      }

      if (signal.aborted) {
        return;
      }
      await delay(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  private async disposeResources(): Promise<void> {
    const errors: unknown[] = [];
    const release = async (operation: () => void | Promise<void>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };

    this.abortController.abort();
    await release(() => this.eventLoopPromise);
    await release(() => this.unsubscribeConfig?.());
    await release(() => this.catalog?.clear());
    await release(() => this.taskManager?.dispose());
    await release(() => this.pool?.disposeAll());
    await release(() => this.forkHookRegistration?.dispose());
    await release(() => this.toolRegistration?.dispose());
    await release(() => this.registration?.dispose());
    if (this.acquired) await release(() => this.host.release(this));

    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not dispose the ACP location: ${errors.map(String).join(", ")}`);
    }
  }
}
