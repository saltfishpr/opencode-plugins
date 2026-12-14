import { CACHE_TTL_MS, type QuotaSnapshot } from "./rpc";

type Result = QuotaSnapshot | null | { reason: "http" | "timeout" | "network"; message: string };

type Entry = {
  connection: string;
  snapshot?: QuotaSnapshot;
  pending?: Promise<Result>;
};

class QuotaCache {
  private readonly entries = new Map<string, Entry>();

  clear(providerID: string) {
    this.entries.delete(providerID);
  }

  async read(providerID: string, connection: string, load: () => Promise<Result>): Promise<Result> {
    let entry = this.entries.get(providerID);
    if (entry?.connection !== connection) {
      // A previous connection's pending request can only update its detached entry.
      entry = { connection };
      this.entries.set(providerID, entry);
    }
    if (entry.pending) return entry.pending;
    if (entry.snapshot) {
      const age = Date.now() - entry.snapshot.updatedAt;
      if (age >= 0 && age < CACHE_TTL_MS) return entry.snapshot;
      delete entry.snapshot;
    }
    try {
      entry.pending = load();
      const result = await entry.pending;
      if (result && "mode" in result) entry.snapshot = result;
      return result;
    } finally {
      delete entry.pending;
    }
  }
}

// OpenCode may load a separate module copy for each location.
const stateKey = Symbol.for("opencode-quota-monitor/server-state/v1");
const scope = globalThis as typeof globalThis & { [stateKey]?: QuotaCache };
export const cache = (scope[stateKey] ??= new QuotaCache());
