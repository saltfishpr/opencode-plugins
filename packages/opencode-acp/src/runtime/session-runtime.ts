import type { Plugin } from "@opencode/plugin";
import {
  AcpSessionNotFoundError,
  AcpUnsupportedCapabilityError,
  type AcpClient,
  type AcpSession,
} from "../acp/index.js";
import { catalogModes, type ActiveTurnRegistration, type AgentConnection } from "./connection.js";
import { logInfo, logWarn } from "../log.js";
import { readBinding, type AcpBinding } from "./session-binding.js";

type RestoreFailure = "unavailable" | "unsupported" | "notFound" | "directory" | "identity" | "loadFailed" | "timeout";

type RestoreResult =
  | { readonly status: "ready"; readonly binding: AcpBinding; readonly client: AcpClient; readonly session: AcpSession }
  | { readonly status: "unbound" }
  | { readonly status: "readonly"; readonly reason: RestoreFailure; readonly detail?: string };

const RESTORE_TIMEOUT_MS = 30_000;

/**
 * One restore attempt per OpenCode session on a connection. Sends and eager
 * opens join the same promise, so two windows never resume the same ACP
 * session twice.
 */
function ensureSession(
  connection: AgentConnection,
  binding: AcpBinding,
  sessionID: string,
  directory: string,
): Promise<RestoreResult> {
  return connection.singleFlight(`${sessionID}\0${directory}`, () =>
    withTimeout(restore(connection, binding, sessionID, directory)),
  );
}

/** The live handle, if it is still usable for this binding. */
export function liveSession(client: AcpClient, binding: AcpBinding): AcpSession | undefined {
  const session = client.getSession(binding.session);
  if (session === undefined || session.kind !== "root" || session.getSnapshot().lifecycle !== "active")
    return undefined;
  return session;
}

async function restore(
  connection: AgentConnection,
  binding: AcpBinding,
  sessionID: string,
  directory: string,
): Promise<RestoreResult> {
  if (binding.agent !== connection.id) return { status: "readonly", reason: "identity", detail: "agent" };
  if (binding.owner !== sessionID) return { status: "readonly", reason: "identity", detail: "owner" };
  if (binding.cwd !== directory) return { status: "readonly", reason: "directory" };
  if (binding.launch !== connection.launchFingerprint) {
    return { status: "readonly", reason: "identity", detail: "launch" };
  }

  let client: AcpClient;
  try {
    client = await connection.ensureClient();
  } catch (error) {
    return { status: "readonly", reason: "unavailable", detail: message(error) };
  }

  const live = liveSession(client, binding);
  if (live !== undefined) {
    await applyRecordedMode(live, binding);
    return { status: "ready", binding, client, session: live };
  }

  const capabilities = client.agentCapabilities?.sessionCapabilities;
  try {
    if (capabilities?.resume != null) {
      const session = await client.resumeSession({ sessionId: binding.session, cwd: directory });
      await applyRecordedMode(session, binding);
      return { status: "ready", binding, client, session };
    }
    if (client.agentCapabilities?.loadSession === true) {
      const session = await client.loadSession({ sessionId: binding.session, cwd: directory });
      await applyRecordedMode(session, binding);
      return { status: "ready", binding, client, session };
    }
    return { status: "readonly", reason: "unsupported" };
  } catch (error) {
    return { status: "readonly", reason: classify(error), detail: message(error) };
  }
}

async function applyRecordedMode(session: AcpSession, binding: AcpBinding): Promise<void> {
  const mode = binding.mode ?? binding.pendingMode;
  if (mode === undefined || mode.length === 0) return;
  await applySessionMode(session, mode).catch(() => {});
}

/**
 * Applies `mode` when the session offers it. Returns `unavailable` when the
 * agent no longer offers that mode, so the caller keeps the agent's own choice.
 */
export async function applySessionMode(
  session: AcpSession,
  mode: string,
): Promise<"applied" | "unchanged" | "unavailable"> {
  const snapshot = session.getSnapshot();
  if (snapshot.mode === mode) return "unchanged";
  if (!catalogModes(snapshot).modes.some((item) => item.value === mode)) return "unavailable";

  await session.setMode(mode);
  logInfo("acp", `mode switched to ${mode}`);
  return "applied";
}

function classify(error: unknown): RestoreFailure {
  if (error instanceof AcpSessionNotFoundError) return "notFound";
  if (error instanceof AcpUnsupportedCapabilityError) return "unsupported";
  const text = message(error);
  if (text.includes("-32002") || /not found/i.test(text)) return "notFound";
  return "loadFailed";
}

async function withTimeout<T>(value: Promise<T>): Promise<T | RestoreResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RestoreResult>((resolve) => {
    timer = setTimeout(() => resolve({ status: "readonly", reason: "timeout" }), RESTORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([value, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One OpenCode session's ACP runtime. It shares the agent's `AcpClient` with
 * every other runtime on the same connection; it owns only its root ACP session
 * handle, its prompt lock and its current turn registration.
 */
export class AcpSessionRuntime {
  private sessionValue: AcpSession | undefined;
  private releaseTurn: (() => void) | undefined;
  private lockTail: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly ctx: Plugin.Context,
    readonly sessionID: string,
    readonly directory: string,
    readonly connection: AgentConnection,
  ) {}

  get agentID(): string {
    return this.connection.id;
  }

  get acpSession(): AcpSession | undefined {
    return this.sessionValue;
  }

  get client(): AcpClient | undefined {
    return this.connection.current;
  }

  attach(session: AcpSession): void {
    this.sessionValue = session;
  }

  /** The live handle for this binding, either cached or found on the shared client. */
  live(binding: AcpBinding): AcpSession | undefined {
    const cached = this.sessionValue;
    if (cached !== undefined && cached.sessionId === binding.session && cached.getSnapshot().lifecycle === "active") {
      return cached;
    }
    const client = this.connection.current;
    return client === undefined ? undefined : liveSession(client, binding);
  }

  /** Resumes or loads the bound ACP session, when this OpenCode session has one. */
  async ensureSession(): Promise<RestoreResult> {
    if (this.disposed) return { status: "readonly", reason: "unavailable" };
    const binding = await readBinding(this.ctx, this.sessionID);
    if (binding === undefined) return { status: "unbound" };

    const result = await ensureSession(this.connection, binding, this.sessionID, this.directory);
    if (result.status === "ready") this.sessionValue = result.session;
    return result;
  }

  /** Creates the root ACP session for a first turn. */
  async createSession(): Promise<AcpSession> {
    if (this.disposed) throw new Error(`ACP session runtime ${this.sessionID} was disposed`);
    const client = await this.connection.ensureClient();
    const session = await client.newSession({ cwd: this.directory });
    this.sessionValue = session;
    return session;
  }

  /**
   * Serializes turns for this OpenCode session. Returns undefined while the
   * agent connection is paused for a settings change.
   */
  async lock(): Promise<(() => void) | undefined> {
    if (this.disposed || this.connection.isPaused || this.connection.isClosed) return undefined;

    const previous = this.lockTail;
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.lockTail = previous.then(() => current);
    await previous;

    if (this.disposed || this.connection.isPaused || this.connection.isClosed) {
      release();
      return undefined;
    }

    this.connection.beginAdmission();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.connection.endAdmission();
      release();
    };
  }

  registerTurn(acpSessionID: string, registration: ActiveTurnRegistration): () => void {
    this.releaseTurn?.();
    const release = this.connection.turns.register(acpSessionID, registration);
    this.releaseTurn = release;
    return () => {
      if (this.releaseTurn === release) this.releaseTurn = undefined;
      release();
    };
  }

  /** Detaches this OpenCode session from its ACP session without deleting remote history. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    this.releaseTurn?.();
    this.releaseTurn = undefined;

    const session = this.sessionValue;
    this.sessionValue = undefined;
    const client = this.connection.current;
    if (session === undefined || client === undefined) return;

    const close = client.agentCapabilities?.sessionCapabilities?.close;
    if (close == null) return;
    try {
      await client.closeSession(session.sessionId);
    } catch (error) {
      logWarn("acp", `could not close ACP session ${session.sessionId}: ${message(error)}`);
    }
  }
}
