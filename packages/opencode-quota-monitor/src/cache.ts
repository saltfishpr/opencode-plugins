import type { FetchErrorReason, QuotaSnapshot } from "./rpc";

const CACHE_TTL_MS = 60_000;
const MIN_REFRESH_DELAY_MS = 1_000;

export type CacheLoadResult =
  | { readonly status: "snapshot"; readonly snapshot: QuotaSnapshot }
  | { readonly status: "empty"; readonly retry: boolean }
  | { readonly status: "error"; readonly reason: FetchErrorReason; readonly message: string };

export type CacheReadResult =
  | { readonly status: "snapshot"; readonly snapshot: QuotaSnapshot; readonly refreshAfterMs: number }
  | { readonly status: "empty"; readonly refreshAfterMs: number | null }
  | { readonly status: "error"; readonly reason: FetchErrorReason; readonly message: string };

type CachedSnapshot = {
  snapshot: QuotaSnapshot;
  expiresAt: number;
};

type Entry = {
  connection: string;
  cached?: CachedSnapshot;
  pending?: Promise<CacheReadResult>;
};

class QuotaCache {
  private readonly entries = new Map<string, Entry>();

  clear(providerID: string) {
    this.entries.delete(providerID);
  }

  read(providerID: string, connection: string, load: () => Promise<CacheLoadResult>): Promise<CacheReadResult> {
    let entry = this.entries.get(providerID);
    if (entry?.connection !== connection) {
      // A previous connection's pending request can only update its detached entry.
      entry = { connection };
      this.entries.set(providerID, entry);
    }

    if (entry.pending) return entry.pending;
    if (entry.cached) {
      const remainingMs = entry.cached.expiresAt - performance.now();
      if (remainingMs > 0) {
        return Promise.resolve({
          status: "snapshot",
          snapshot: entry.cached.snapshot,
          refreshAfterMs: Math.max(MIN_REFRESH_DELAY_MS, Math.ceil(remainingMs)),
        });
      }
      delete entry.cached;
    }

    const current = entry;
    const pending = Promise.resolve()
      .then(load)
      .then((result): CacheReadResult => {
        if (result.status === "snapshot") {
          current.cached = { snapshot: result.snapshot, expiresAt: performance.now() + CACHE_TTL_MS };
          return { status: "snapshot", snapshot: result.snapshot, refreshAfterMs: CACHE_TTL_MS };
        }
        if (result.status === "empty") {
          return { status: "empty", refreshAfterMs: result.retry ? CACHE_TTL_MS : null };
        }
        return result;
      })
      .finally(() => {
        if (current.pending === pending) delete current.pending;
      });
    current.pending = pending;
    return pending;
  }
}

// OpenCode may load a separate module copy for each location.
const stateKey = Symbol.for("opencode-quota-monitor/server-state/v2");
const scope = globalThis as typeof globalThis & { [stateKey]?: QuotaCache };
export const cache = (scope[stateKey] ??= new QuotaCache());
