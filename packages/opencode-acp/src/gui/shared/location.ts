import type { Rpc } from "@opencode/plugin/rpc";

import { delay } from "../../async.js";

const BACKOFF_MS = [0, 100, 200, 400, 800, 1600] as const;

/** The failures the host's RPC layer returns; handler errors carry their own names. */
type SystemErrorType = Rpc.SystemError["type"];

function errorType(error: unknown): SystemErrorType | undefined {
  if (typeof error !== "object" || error === null || !("type" in error)) return undefined;
  const type = error.type;
  return typeof type === "string" ? (type as SystemErrorType) : undefined;
}

/** The host rejects RPCs until the directory's location has registered its plugins. */
function isLocationUnavailable(error: unknown): boolean {
  return errorType(error) === "rpc.unavailable";
}

/**
 * Retries a read-only call while its location finishes loading. Never use this
 * for a mutation: `rpc.unavailable` also covers a call interrupted midway, so a
 * retry could apply the change twice.
 */
export async function retryUnavailable<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const backoff = BACKOFF_MS[attempt];
      if (backoff === undefined || !isLocationUnavailable(error)) throw error;
      if (backoff > 0) await delay(backoff);
      signal?.throwIfAborted();
    }
  }
}
