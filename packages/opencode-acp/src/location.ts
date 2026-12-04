import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { ElicitationBroker } from "./interaction/elicitation.js";
import { PermissionBroker } from "./interaction/permission.js";
import { ProviderBridge } from "./provider/bridge.js";
import { registerProviderGuard } from "./provider/guard.js";
import { AcpRpc } from "./rpc.js";
import type { AcpServer } from "./server.js";
import { TaskError, TaskService } from "./task/service.js";
import { registerTools } from "./task/tools.js";

export class AcpLocation {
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
      await location.dispose();
      throw error;
    }
    return location;
  }

  get context(): Plugin.Context {
    return this.ctx;
  }

  private async start(): Promise<void> {
    await this.host.acquire(this);

    const permission = new PermissionBroker(this.ctx);
    const elicitation = new ElicitationBroker();
    const tasks = new TaskService({
      ctx: this.ctx,
      directory: this.ctx.location.directory,
      runID: this.host.runID,
      agents: () => this.host.agents,
      registry: this.host.registry,
      dispatcher: this.host.dispatcher,
      permission,
      elicitation,
    });
    this.permission = permission;
    this.elicitation = elicitation;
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
      void registration.events.emit("taskChanged", event);
    });
    elicitation.setEmitter({
      request: (view) => {
        void registration.events.emit("elicitation", view);
      },
      cancelled: (event) => {
        void registration.events.emit("elicitationCancelled", event);
      },
    });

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
    });
    this.bridge = bridge;
    await bridge.start();
  }

  async dispose(): Promise<void> {
    try {
      await this.bridge?.dispose();
    } finally {
      try {
        await this.guard?.dispose();
      } finally {
        try {
          await this.tools?.dispose();
        } finally {
          try {
            await this.tasks?.dispose();
          } finally {
            this.permission?.close();
            this.elicitation?.close();
            try {
              await this.registration?.dispose();
            } finally {
              await this.host.release(this);
            }
          }
        }
      }
    }
  }
}
