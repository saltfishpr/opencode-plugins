import type { Plugin } from "@opencode/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { logWarn } from "./log.js";
import { AcpRpc } from "./rpc.js";
import type { AcpServer } from "./server.js";

/** A location's RPC registration; the first location loads settings and the last releases them. */
export class AcpLocation {
  private acquired = false;
  private disposal?: Promise<void>;
  private registration?: RpcRegistration<typeof AcpRpc>;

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

    this.registration = await this.ctx.rpc.register(AcpRpc, {
      getSettings: () => this.host.settings(this.ctx),
      saveAgent: ({ revision, create, agent }) => this.host.saveAgent(this.ctx, revision, create, agent),
      removeAgent: ({ revision, id }) => this.host.removeAgent(this.ctx, revision, id),
      setEnabled: ({ revision, id, enabled }) => this.host.setEnabled(this.ctx, revision, id, enabled),
      setLogLevel: ({ revision, logLevel }) => this.host.setLogLevel(this.ctx, revision, logLevel),
    });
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

    await release(() => this.registration?.dispose());
    if (this.acquired) await release(() => this.host.release(this));
    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not dispose the ACP location: ${errors.map(String).join(", ")}`);
    }
  }
}
