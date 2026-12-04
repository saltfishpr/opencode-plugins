import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionOutcome,
  RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import { AcpClient } from "../acp/index.js";
import { sameLaunch, type AgentConfig } from "../config.js";
import { logDebug, logError, logInfo, logWarn } from "../log.js";
import type { AgentStatus } from "../rpc.js";
import {
  CatalogError,
  catalogFailureOf,
  discoverCatalog,
  findExecutable,
  type Catalog,
  type CatalogFailure,
} from "./catalog.js";
import type { ReverseRequestDispatcher } from "../interaction/reverse-requests.js";

/** The catalog discovery is a single tool call; a stuck agent must not hang it forever. */
const DISCOVERY_TIMEOUT_MS = 30_000;

type CatalogEntry =
  | { readonly status: "discovering"; readonly promise: Promise<Catalog> }
  | { readonly status: "ready"; readonly catalog: Catalog }
  | { readonly status: "failed"; readonly failure: CatalogFailure };

export interface AgentHost {
  readonly dispatcher: ReverseRequestDispatcher;
  readonly onCatalogChanged?: () => void;
}

/**
 * One configured agent's shared ACP process. The process is server-scoped and
 * hosts every task and provider session. A launch change waits for active
 * leases to finish; new leases are refused while the restart is pending.
 */
export class AgentConnection {
  private config: AgentConfig | undefined;
  private pending: { readonly agent: AgentConfig | undefined } | undefined;
  private client: AcpClient | undefined;
  private starting: Promise<AcpClient> | undefined;
  private activeLeases = 0;
  private generation = 0;
  private closed = false;
  private readonly catalogs = new Map<string, CatalogEntry>();

  constructor(
    agent: AgentConfig,
    private readonly host: AgentHost,
  ) {
    this.config = agent;
  }

  get active(): number {
    return this.activeLeases;
  }

  private get executable(): string | undefined {
    return this.config === undefined ? undefined : findExecutable(this.config);
  }

  get available(): boolean {
    return (
      !this.closed &&
      this.config !== undefined &&
      this.config.enabled &&
      this.pending === undefined &&
      this.executable !== undefined
    );
  }

  setConfig(next: AgentConfig | undefined): void {
    if (this.closed) return;

    if (next === undefined || !next.enabled) {
      if (this.activeLeases === 0) this.apply(undefined);
      else this.pending = { agent: undefined };
      return;
    }

    const current = this.config;
    if (current !== undefined && current.enabled && sameLaunch(current, next)) {
      this.config = next;
      return;
    }

    if (this.activeLeases === 0) this.apply(next);
    else this.pending = { agent: next };
  }

  /** Reserves the connection for an active turn or task; false while a restart is pending. */
  lease(): boolean {
    if (!this.available) return false;
    this.activeLeases += 1;
    return true;
  }

  release(): void {
    this.activeLeases = Math.max(0, this.activeLeases - 1);
    if (this.activeLeases > 0 || this.pending === undefined) return;

    const pending = this.pending;
    this.pending = undefined;
    this.apply(pending.agent);
  }

  status(directory: string): AgentStatus {
    if (this.config === undefined || !this.config.enabled) return "disabled";
    if (this.executable === undefined) return "missing";

    const entry = this.catalogs.get(directory);
    if (entry?.status === "ready") return "ready";
    if (entry?.status === "failed") return "failed";
    return "discovering";
  }

  failure(directory: string): CatalogFailure | undefined {
    const entry = this.catalogs.get(directory);
    return entry?.status === "failed" ? entry.failure : undefined;
  }

  catalog(directory: string): Catalog | undefined {
    const entry = this.catalogs.get(directory);
    return entry?.status === "ready" ? entry.catalog : undefined;
  }

  /** Drops a cached catalog and starts a fresh probe; a running probe is reused. */
  refreshCatalog(directory: string): Promise<Catalog> {
    const entry = this.catalogs.get(directory);
    if (entry?.status === "discovering") return entry.promise;
    this.catalogs.delete(directory);
    return this.ensureCatalog(directory);
  }

  /**
   * Returns only a complete catalog. A failure is cached as a status so the
   * settings view can explain it, but the next call retries the whole probe.
   */
  ensureCatalog(directory: string): Promise<Catalog> {
    if (!this.available) {
      return Promise.reject(
        new CatalogError(
          "discovery",
          this.status(directory) === "missing" ? "The agent executable was not found." : "The agent is not available.",
        ),
      );
    }

    const entry = this.catalogs.get(directory);
    if (entry?.status === "ready") return Promise.resolve(entry.catalog);
    if (entry?.status === "discovering") return entry.promise;

    const promise = this.discover(directory);
    const discovering: CatalogEntry = { status: "discovering", promise };
    this.catalogs.set(directory, discovering);
    void promise.then(
      (catalog) => {
        if (this.catalogs.get(directory) === discovering) {
          this.catalogs.set(directory, { status: "ready", catalog });
          this.host.onCatalogChanged?.();
        }
      },
      (error: unknown) => {
        if (this.catalogs.get(directory) === discovering) {
          this.catalogs.set(directory, { status: "failed", failure: catalogFailureOf(error) });
          this.host.onCatalogChanged?.();
        }
      },
    );
    return promise;
  }

  async ensureClient(): Promise<AcpClient> {
    const config = this.config;
    if (this.closed || config === undefined || !config.enabled) throw new Error("The ACP agent is not available.");

    const executable = this.executable;
    if (executable === undefined) throw new Error("The ACP agent executable was not found.");

    const current = this.client;
    if (current?.state === "ready") return current;
    if (this.starting !== undefined) return this.starting;

    if (current !== undefined) {
      this.client = undefined;
      const hadCatalogs = this.catalogs.size > 0;
      this.catalogs.clear();
      if (hadCatalogs) this.host.onCatalogChanged?.();
      await current.dispose().catch(() => {});
    }

    const generation = this.generation;
    const run = this.startClient(config, executable).then(async (client) => {
      if (this.closed || generation !== this.generation) {
        await client.dispose().catch(() => {});
        throw new Error("The ACP agent restarted before it was ready.");
      }
      this.client = client;
      return client;
    });

    let tracked: Promise<AcpClient>;
    tracked = run.finally(() => {
      if (this.starting === tracked) this.starting = undefined;
    });
    this.starting = tracked;
    return tracked;
  }

  close(): void {
    this.closed = true;
    this.generation += 1;
    this.pending = undefined;
    this.catalogs.clear();

    const client = this.client;
    this.client = undefined;
    if (client !== undefined) void client.dispose().catch(() => {});
  }

  private apply(next: AgentConfig | undefined): void {
    this.generation += 1;
    this.catalogs.clear();

    const client = this.client;
    this.client = undefined;
    if (client !== undefined) void client.dispose().catch(() => {});

    this.config = next;
    this.host.onCatalogChanged?.();
  }

  private async discover(directory: string): Promise<Catalog> {
    const client = await this.ensureClient();
    logInfo("acp", `discovering models for ${this.config?.id ?? "agent"} in ${directory}`);
    try {
      return await withTimeout(discoverCatalog(client, directory), DISCOVERY_TIMEOUT_MS);
    } catch (error) {
      logWarn("acp", `model discovery failed for ${this.config?.id ?? "agent"} in ${directory}: ${messageOf(error)}`);
      throw error;
    }
  }

  private async startClient(config: AgentConfig, executable: string): Promise<AcpClient> {
    const client: AcpClient = new AcpClient({
      command: executable,
      args: [...config.args],
      env: config.env,
      clientInfo: { name: "opencode-acp", version: "0.1.1" },
      logger: {
        debug: (value) => logDebug("acp", value),
        info: (value) => logInfo("acp", value),
        warn: (value) => logWarn("acp", value),
        error: (value) => logError("acp", value),
      },
      host: {
        permission: (params: RequestPermissionRequest, context): Promise<RequestPermissionOutcome> =>
          this.host.dispatcher.permission(client, params, context),
        elicitation: {
          modes: ["form"],
          create: (params: CreateElicitationRequest, context): Promise<CreateElicitationResponse> =>
            this.host.dispatcher.elicitation(client, params, context),
        },
      },
    });

    try {
      await client.start();
      client.subscribe((event) => {
        if (event.type !== "exit" || this.client !== client) return;
        this.client = undefined;
        this.catalogs.clear();
        logWarn("acp", `agent ${config.id} exited; the next call restarts it`);
        this.host.onCatalogChanged?.();
      });
      return client;
    } catch (error) {
      await client.dispose().catch(() => {});
      throw error;
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CatalogError("timeout", "Catalog discovery timed out.")), ms);
    timer.unref?.();

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
