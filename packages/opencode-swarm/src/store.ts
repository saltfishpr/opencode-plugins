import type { Plugin } from "@opencode/plugin";
import { SWARM_STORAGE_PREFIX, type SwarmRecord } from "./types.js";

type StorageJson = Parameters<Plugin.Context["storage"]["set"]>[1];

function storageKey(coordinatorSessionID: string): string {
  return `${SWARM_STORAGE_PREFIX}${coordinatorSessionID}`;
}

function isSwarmRecord(value: unknown): value is SwarmRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.id === "string" &&
    typeof candidate.coordinatorSessionID === "string" &&
    typeof candidate.directory === "string" &&
    typeof candidate.head === "number" &&
    typeof candidate.members === "object" &&
    candidate.members !== null &&
    Array.isArray(candidate.messages)
  );
}

/** Persists SwarmRecord snapshots to OpenCode plugin storage with per-swarm serialization. */
export class SwarmStore {
  private readonly writeQueues = new Map<string, Promise<void>>();

  async loadAll(ctx: Plugin.Context): Promise<SwarmRecord[]> {
    const records: SwarmRecord[] = [];
    let after: string | undefined;

    for (;;) {
      const page = await ctx.storage.scan({
        prefix: SWARM_STORAGE_PREFIX,
        ...(after !== undefined ? { after } : {}),
        limit: 100,
      });

      for (const entry of page.entries) {
        if (isSwarmRecord(entry.value)) {
          // Clone to detach from any shared storage reference.
          records.push(JSON.parse(JSON.stringify(entry.value)) as SwarmRecord);
        } else {
          console.warn(`[opencode-swarm] Skipping unrecognized storage entry "${entry.key}".`);
        }
      }

      if (!page.next) {
        break;
      }
      after = page.next;
    }

    return records;
  }

  save(ctx: Plugin.Context, swarm: SwarmRecord): Promise<void> {
    const serialized = JSON.parse(JSON.stringify(swarm)) as StorageJson;
    return this.enqueue(swarm.coordinatorSessionID, async () => {
      await ctx.storage.set(storageKey(swarm.coordinatorSessionID), serialized);
    });
  }

  remove(ctx: Plugin.Context, coordinatorSessionID: string): Promise<void> {
    return this.enqueue(coordinatorSessionID, async () => {
      await ctx.storage.remove(storageKey(coordinatorSessionID));
    });
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.writeQueues.values()]);
  }

  private enqueue(id: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.writeQueues.get(id) ?? Promise.resolve();
    const pending = previous.then(operation);
    const settled = pending.then(
      () => {},
      () => {},
    );
    this.writeQueues.set(id, settled);
    void settled.finally(() => {
      if (this.writeQueues.get(id) === settled) {
        this.writeQueues.delete(id);
      }
    });
    return pending;
  }
}
