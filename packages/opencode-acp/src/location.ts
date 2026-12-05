import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { delay } from "./async.js";
import { ElicitationBroker } from "./interaction/elicitation.js";
import { PermissionBroker } from "./interaction/permission.js";
import { LocationEvents } from "./location-events.js";
import { logWarn } from "./log.js";
import { ProviderBridge } from "./provider/bridge.js";
import { registerProviderGuard } from "./provider/guard.js";
import { AcpRpc } from "./rpc.js";
import type { AcpServer } from "./server.js";
import { TaskError, TaskService } from "./task/service.js";
import { registerTools } from "./task/tools.js";

export class AcpLocation {
  private acquired = false;
  private disposal?: Promise<void>;
  private events?: LocationEvents;
  private readonly sessions = new Map<string, { controller: AbortController; users: number }>();
  private readonly cancellationNotices = new Set<Promise<void>>();
  private registration?: RpcRegistration<typeof AcpRpc>;
  private tools?: Registration;
  private guard?: Registration;
  private bridge?: ProviderBridge;
  private tasks?: TaskService;
  private permission?: PermissionBroker;
  private elicitation?: ElicitationBroker;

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

  private async start(): Promise<void> {
    await this.host.acquire(this);
    this.acquired = true;

    const permission = (this.permission = new PermissionBroker(this.ctx));
    const elicitation = (this.elicitation = new ElicitationBroker(this.ctx.location.directory));
    const tasks = new TaskService({
      ctx: this.ctx,
      directory: this.ctx.location.directory,
      runID: this.host.runID,
      agents: () => this.host.agents,
      registry: this.host.registry,
      dispatcher: this.host.dispatcher,
      permission,
      elicitation,
      trackSession: (sessionID) => this.trackSession(sessionID),
    });
    this.tasks = tasks;

    const registration = await this.ctx.rpc.register(AcpRpc, {
      getSettings: (input) => this.host.settings(this.ctx, input.refresh === true),
      saveAgent: ({ revision, create, agent }) => this.host.saveAgent(this.ctx, revision, create, agent),
      removeAgent: ({ revision, id }) => this.host.removeAgent(this.ctx, revision, id),
      setEnabled: ({ revision, id, enabled }) => this.host.setEnabled(this.ctx, revision, id, enabled),
      refreshAgent: ({ id }) => this.host.refreshAgent(this.ctx, id),
      setDefaultMode: ({ revision, id, defaultMode }) => this.host.setDefaultMode(this.ctx, revision, id, defaultMode),
      setLogLevel: ({ revision, logLevel }) => this.host.setLogLevel(this.ctx, revision, logLevel),
      listTasks: async ({ sessionID }) => ({ tasks: await tasks.list(sessionID) }),
      stopTask: async ({ taskID }) => {
        try {
          await tasks.stop(taskID);
          return { status: "ok" };
        } catch (error) {
          return { status: error instanceof TaskError ? "notFound" : "saveFailed" };
        }
      },
      pendingElicitations: async ({ sessionID }) => ({ requests: elicitation.pendingRequests(sessionID) }),
      settleElicitation: async ({ requestID, formID, action, content }) => ({
        status: elicitation.settleRequest(requestID, formID, action, content) ? "ok" : "notFound",
      }),
    });
    this.registration = registration;

    tasks.setEmitter((event) => {
      void registration.events.emit("taskChanged", event).catch((error: unknown) => {
        logWarn("acp", `could not publish task ${event.taskID}: ${error}`);
      });
    });
    elicitation.setEmitter({
      request: (view) => {
        void registration.events.emit("elicitation", view).catch((error: unknown) => {
          logWarn("acp", `could not offer form ${view.formID} for session ${view.sessionID}: ${error}`);
        });
      },
      cancelled: (event) => {
        const notice = registration.events
          .emit("elicitationCancelled", event)
          .catch((error: unknown) => {
            logWarn("acp", `could not cancel form ${event.formID} for session ${event.sessionID}: ${error}`);
          })
          .finally(() => this.cancellationNotices.delete(notice));
        this.cancellationNotices.add(notice);
      },
    });
    this.events = new LocationEvents(this.ctx, "interaction");
    this.events
      .on("permission.asked", ({ data }) => {
        permission.asked(data.sessionID, data.id, data.metadata?.["acpRequest"]);
      })
      .on("permission.replied", ({ data }) => {
        permission.replied(data.sessionID, data.requestID, data.reply);
      })
      .on("form.replied", ({ data }) => {
        elicitation.settleForm(data.sessionID, data.id, "accept", data.answer);
      })
      .on("form.cancelled", ({ data }) => {
        elicitation.settleForm(data.sessionID, data.id, "cancel");
      })
      .on("session.deleted", ({ data: { sessionID } }) => {
        elicitation.cancelSession(sessionID);
        permission.cancelSession(sessionID);
        const tracked = this.sessions.get(sessionID);
        this.sessions.delete(sessionID);
        tracked?.controller.abort();
        void this.tasks?.handleSessionDeleted(sessionID).catch((error: unknown) => {
          logWarn("acp", `could not clear tasks for deleted session ${sessionID}: ${error}`);
        });
      })
      .start();

    this.tools = await registerTools(this.ctx, tasks);
    this.guard = await registerProviderGuard(this.ctx);

    const bridge = new ProviderBridge({
      ctx: this.ctx,
      directory: this.ctx.location.directory,
      agents: () => this.host.agents,
      registry: this.host.registry,
      dispatcher: this.host.dispatcher,
      permission,
      elicitation,
      trackSession: (sessionID) => this.trackSession(sessionID),
    });
    this.bridge = bridge;
    await bridge.start();
  }

  trackSession(sessionID: string): { readonly signal: AbortSignal; release(): void } {
    if (this.disposal !== undefined) return { signal: AbortSignal.abort(), release() {} };

    let entry = this.sessions.get(sessionID);
    if (entry === undefined) {
      entry = { controller: new AbortController(), users: 0 };
      this.sessions.set(sessionID, entry);
    }
    const tracked = entry;
    tracked.users += 1;
    let released = false;
    return {
      signal: tracked.controller.signal,
      release: () => {
        if (released) return;
        released = true;
        tracked.users -= 1;
        if (tracked.users === 0 && this.sessions.get(sessionID) === tracked) this.sessions.delete(sessionID);
      },
    };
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

  private async disposeResources(): Promise<void> {
    const errors: unknown[] = [];
    const release = async (operation: () => void | Promise<void>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };

    const eventsClosed = release(() => this.events?.dispose());
    const permissionClosed = release(() => this.permission?.close());
    const elicitationClosed = release(() => this.elicitation?.close());
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const { controller } of sessions) controller.abort();

    await eventsClosed;
    await release(() => this.bridge?.dispose());
    await release(() => this.guard?.dispose());
    await release(() => this.tools?.dispose());
    await release(() => this.tasks?.dispose());
    await permissionClosed;
    await elicitationClosed;

    if (this.cancellationNotices.size > 0) {
      const timer = new AbortController();
      await Promise.race([Promise.all(this.cancellationNotices), delay(500, timer.signal)]);
      timer.abort();
      this.cancellationNotices.clear();
    }
    await release(() => this.registration?.dispose());
    if (this.acquired) await release(() => this.host.release(this));
    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not dispose the ACP location: ${errors.map(String).join(", ")}`);
    }
  }
}
