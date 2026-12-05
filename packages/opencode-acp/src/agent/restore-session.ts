import { isAbsolute, resolve } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import {
  AcpCancelledError,
  AcpError,
  AcpInvalidArgumentError,
  AcpNotStartedError,
  AcpReadOnlySessionError,
  AcpRequestError,
  AcpSessionBusyError,
  AcpUnsupportedCapabilityError,
  type AcpClient,
  type AcpSession,
  type LoadSessionOptions,
} from "../acp/index.js";
import { logDebug } from "../log.js";

const NON_FALLBACK_RPC_CODES = new Set([-32000, -32800, -32022, -32700, -32600]);

export async function restoreAcpSession(
  client: AcpClient,
  options: Pick<LoadSessionOptions, "sessionId" | "cwd" | "mcpServers">,
  signal: AbortSignal,
): Promise<AcpSession> {
  const checkCancelled = (): void => {
    if (signal.aborted) throw new AcpCancelledError();
  };

  checkCancelled();
  if (!client.isReady()) throw new AcpNotStartedError();

  const existing = client.getSession(options.sessionId);
  if (existing !== undefined) {
    const snapshot = existing.getSnapshot();
    if (snapshot.kind !== "root") throw new AcpReadOnlySessionError("restore");
    if (snapshot.lifecycle === "loading" || snapshot.isPrompting) {
      throw new AcpSessionBusyError(`ACP session "${options.sessionId}" is busy`);
    }
    if (snapshot.canPrompt) {
      if (!isAbsolute(options.cwd) || resolve(snapshot.cwd) !== resolve(options.cwd)) {
        throw new AcpInvalidArgumentError("The ACP session directory does not match the requested directory");
      }
      checkCancelled();
      return existing;
    }
  }

  let resumeError: AcpRequestError | undefined;
  if (client.agentCapabilities?.sessionCapabilities?.resume != null) {
    checkCancelled();
    try {
      const session = await client.resumeSession(options);
      checkCancelled();
      return session;
    } catch (error) {
      checkCancelled();
      logRestoreFailure("session/resume", error);
      if (
        !(error instanceof AcpRequestError) ||
        error.method !== "session/resume" ||
        !(error.cause instanceof RequestError) ||
        NON_FALLBACK_RPC_CODES.has(error.rpcCode) ||
        !client.isReady() ||
        client.agentCapabilities?.loadSession !== true
      ) {
        throw error;
      }
      resumeError = error;
    }
  }

  if (client.agentCapabilities?.loadSession !== true) {
    throw new AcpUnsupportedCapabilityError("session/resume or session/load");
  }
  checkCancelled();
  try {
    const session = await client.loadSession(options);
    checkCancelled();
    return session;
  } catch (error) {
    checkCancelled();
    logRestoreFailure("session/load", error);
    if (resumeError === undefined) throw error;
    throw new AggregateError([resumeError, error], "ACP session/resume and session/load both failed");
  }
}

function logRestoreFailure(method: string, error: unknown): void {
  const category =
    error instanceof AcpRequestError
      ? `RPC ${error.rpcCode}`
      : error instanceof AcpError
        ? error.code
        : error instanceof Error
          ? error.name
          : "unknown error";
  logDebug("acp", `${method} failed (${category})`);
}
