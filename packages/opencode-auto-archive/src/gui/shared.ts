const BACKOFF_MS = [0, 100, 200, 400, 800, 1600] as const;

function isLocationUnavailable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    (error as { type?: unknown }).type === "rpc.unavailable"
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries a read-only call while its location finishes loading. Never use this
 * for a mutation: `rpc.unavailable` also covers a call interrupted midway, so a
 * retry could apply the change twice.
 */
export async function retryUnavailable<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const backoff = BACKOFF_MS[attempt];
      if (backoff === undefined || !isLocationUnavailable(error)) throw error;
      if (backoff > 0) await delay(backoff);
    }
  }
}
