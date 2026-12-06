import { AcpClient } from "../acp/index.js";
import type { AcpLogger } from "../acp/logger.js";
import type { HostContext, RequestPermissionOutcome, RequestPermissionRequest } from "../acp/index.js";
import type { AgentConfig } from "../config.js";
import { logDebug, logError, logInfo, logWarn } from "../log.js";

export type SessionPermissionHandler = (
  request: RequestPermissionRequest,
  hostCtx: HostContext,
) => Promise<RequestPermissionOutcome>;

interface PooledClient {
  readonly agentId: string;
  readonly processHash: string;
  readonly client: AcpClient;
  retiring: boolean;
  unsubscribeRetire?: () => void;
}

const CLIENT_INFO = {
  name: "opencode-acp",
  version: "0.1.1",
} as const;

const DEAD_STATES = new Set(["failed", "exited", "disposed", "disposing"]);

/** Deterministic fingerprint for settings that require a new ACP child process. */
export function computeAgentProcessHash(agent: AgentConfig): string {
  const sortedEnv = Object.keys(agent.env)
    .sort()
    .map((key) => [key, agent.env[key]] as const);
  return JSON.stringify({
    command: agent.command,
    args: agent.args,
    env: sortedEnv,
  });
}

function formatLogDetails(message: string, details: unknown): string {
  if (details === undefined) return message;
  if (details instanceof Error) return `${message}: ${details.message}`;
  if (typeof details === "string") return `${message}: ${details}`;
  try {
    return `${message}: ${JSON.stringify(details)}`;
  } catch {
    return `${message}: ${String(details)}`;
  }
}

function createAcpLogger(agentId: string): AcpLogger {
  const prefix = `acp:${agentId}`;
  return {
    debug(message, details) {
      logDebug(prefix, formatLogDetails(message, details));
    },
    info(message, details) {
      logInfo(prefix, formatLogDetails(message, details));
    },
    warn(message, details) {
      logWarn(prefix, formatLogDetails(message, details));
    },
    error(message, error) {
      logError(prefix, formatLogDetails(message, error));
    },
  };
}

function hasLiveSessions(client: AcpClient): boolean {
  const snapshot = client.getSnapshot();
  return snapshot.sessions.some((session) => session.lifecycle === "active" || session.lifecycle === "loading");
}

/**
 * Manages one `AcpClient` child process per configured agent within a single
 * OpenCode location and routes reverse permission requests by ACP session ID.
 */
export class AcpClientPool {
  private readonly active = new Map<string, PooledClient>();
  private readonly retiring = new Set<PooledClient>();
  private readonly permissionHandlers = new Map<string, SessionPermissionHandler>();
  private disposed = false;

  constructor(private readonly cwd: string) {}

  registerPermissionHandler(acpSessionId: string, handler: SessionPermissionHandler): () => void {
    this.permissionHandlers.set(acpSessionId, handler);
    return () => {
      if (this.permissionHandlers.get(acpSessionId) === handler) {
        this.permissionHandlers.delete(acpSessionId);
      }
    };
  }

  async acquireClient(agent: AgentConfig): Promise<AcpClient> {
    if (this.disposed) {
      throw new Error("ACP client pool has been disposed.");
    }

    const processHash = computeAgentProcessHash(agent);
    const existing = this.active.get(agent.id);

    if (existing !== undefined) {
      if (existing.processHash === processHash && !DEAD_STATES.has(existing.client.state)) {
        try {
          await existing.client.start();
          if (existing.client.isReady()) {
            return existing.client;
          }
        } catch (error) {
          if (this.active.get(agent.id) === existing) {
            this.active.delete(agent.id);
          }
          void existing.client.dispose().catch(() => {});
          throw error;
        }
      }

      if (this.active.get(agent.id) === existing) {
        this.retireEntry(existing);
      }
    }

    const client = new AcpClient({
      command: agent.command,
      args: [...agent.args],
      cwd: this.cwd,
      env: { ...agent.env },
      clientInfo: CLIENT_INFO,
      host: {
        permission: (request, hostCtx) => this.routePermission(request, hostCtx),
      },
      logger: createAcpLogger(agent.id),
      experimental: { unstable: true },
    });

    const entry: PooledClient = {
      agentId: agent.id,
      processHash,
      client,
      retiring: false,
    };
    this.active.set(agent.id, entry);

    try {
      await client.start();
      if (this.disposed) {
        await client.dispose().catch(() => {});
        throw new Error("ACP client pool has been disposed.");
      }
      return client;
    } catch (error) {
      if (this.active.get(agent.id) === entry) {
        this.active.delete(agent.id);
      }
      void client.dispose().catch(() => {});
      throw error;
    }
  }

  /** Retires active clients whose configuration was changed, disabled, or removed. */
  handleConfigChanged(agents: readonly AgentConfig[]): void {
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    for (const [agentId, entry] of [...this.active.entries()]) {
      const next = byId.get(agentId);
      if (next === undefined || !next.enabled || computeAgentProcessHash(next) !== entry.processHash) {
        this.retireEntry(entry);
      }
    }
  }

  async disposeAll(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.permissionHandlers.clear();

    const entries = [...this.active.values(), ...this.retiring];
    this.active.clear();
    this.retiring.clear();

    await Promise.allSettled(
      entries.map(async (entry) => {
        entry.unsubscribeRetire?.();
        entry.unsubscribeRetire = undefined;
        await entry.client.dispose();
      }),
    );
  }

  private retireEntry(entry: PooledClient): void {
    if (this.active.get(entry.agentId) === entry) {
      this.active.delete(entry.agentId);
    }
    if (entry.retiring) return;
    entry.retiring = true;

    const tryDispose = (): void => {
      if (entry.client.state === "starting") return;
      if (hasLiveSessions(entry.client)) return;
      entry.unsubscribeRetire?.();
      entry.unsubscribeRetire = undefined;
      this.retiring.delete(entry);
      void entry.client.dispose().catch((error: unknown) => {
        logDebug(`acp:${entry.agentId}`, `could not dispose retired client: ${error}`);
      });
    };

    this.retiring.add(entry);
    entry.unsubscribeRetire = entry.client.subscribe((event) => {
      if (event.type === "session" || event.type === "exit" || event.type === "state") {
        tryDispose();
      }
    });
    tryDispose();
  }

  private async routePermission(
    request: RequestPermissionRequest,
    hostCtx: HostContext,
  ): Promise<RequestPermissionOutcome> {
    const directId = hostCtx.sessionId ?? request.sessionId;
    let handler = this.permissionHandlers.get(directId);

    // Subagent sessions inherit permission routing from their root session.
    if (handler === undefined) {
      let current = hostCtx.session ?? hostCtx.client.getSession(directId);
      const visited = new Set<string>([directId]);
      while (current !== undefined && current.parentSessionId !== null) {
        const parentId = current.parentSessionId;
        if (visited.has(parentId)) break;
        visited.add(parentId);
        handler = this.permissionHandlers.get(parentId);
        if (handler !== undefined) break;
        current = hostCtx.client.getSession(parentId);
      }
    }

    if (handler === undefined) {
      return { outcome: "cancelled" };
    }

    return handler(request, hostCtx);
  }
}
