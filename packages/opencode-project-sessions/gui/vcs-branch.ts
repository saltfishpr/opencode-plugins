import { groupKey, isRecord, normalizeServerKey } from "./model";

export type BranchItem = { readonly server: string; readonly directory: string };

export type BranchReader = {
  /** Cached branch of `directory`, or `undefined` when unknown or outside Git. Pure read, safe in render. */
  branch(server: string, directory: string): string | undefined;
  /** Schedules deferred background fetches for uncached directories. Never fires `notify` synchronously. */
  prefetch(items: readonly BranchItem[]): void;
  start(): void;
  stop(): void;
};

const TIMEOUT_SECONDS = 10;

function extractBranch(json: unknown): string | null {
  if (!isRecord(json)) return null;
  const body = "data" in json ? json.data : json;
  if (!isRecord(body) || !isRecord(body.branch)) return null;
  return typeof body.branch.current === "string" && body.branch.current !== "" ? body.branch.current : null;
}

function eventDirectory(event: ServerEvent): string | undefined {
  const data: unknown = event.data;
  const nested = isRecord(data) && isRecord(data.eventLocation) ? data.eventLocation.directory : undefined;
  const directory = nested ?? event.directory;
  return typeof directory === "string" && directory !== "" ? directory : undefined;
}

export function createVcsBranches(ctx: WindowContext, notify: () => void): BranchReader {
  const Server = ctx.GetService("Server");

  // `null` caches a checked non-Git directory so scrolling does not refetch it.
  const cache = new Map<string, string | null>();
  const inFlight = new Set<string>();
  const stale = new Set<string>();
  const queued = new Map<string, BranchItem>();
  let pendingBatch: TaskHandle | undefined;
  let connection: Connection | undefined;
  let active = false;
  let epoch = 0;

  function fetchOne(server: string, directory: string, force = false): void {
    if (!active) return;
    const key = groupKey(server, directory);
    if (!force && cache.has(key)) return;
    if (inFlight.has(key)) {
      if (force) stale.add(key);
      return;
    }
    inFlight.add(key);
    const token = epoch;
    const path = `/api/vcs?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    void Server.RequestAsync("GET", path, undefined, { server, timeout: TIMEOUT_SECONDS })
      .then((res) => {
        if (token !== epoch) return;
        inFlight.delete(key);
        if (res.ok) {
          const prev = cache.get(key) ?? null;
          const next = extractBranch(res.json);
          cache.set(key, next);
          if (prev !== next) notify();
        }
        if (stale.delete(key)) fetchOne(server, directory, true);
      })
      .catch(() => {
        if (token === epoch) {
          inFlight.delete(key);
          stale.delete(key);
        }
      });
  }

  return {
    branch: (server, directory) => cache.get(groupKey(server, directory)) ?? undefined,
    prefetch(items) {
      if (!active) return;
      for (const item of items) {
        const key = groupKey(item.server, item.directory);
        if (!cache.has(key) && !inFlight.has(key)) queued.set(key, item);
      }
      if (!queued.size) return;
      pendingBatch ??= task.defer(() => {
        pendingBatch = undefined;
        for (const [key, item] of queued) {
          queued.delete(key);
          if (active) fetchOne(item.server, item.directory);
        }
      });
    },
    start() {
      if (active) return;
      active = true;
      epoch++;
      cache.clear();
      connection = Server.OnEvent("vcs.branch.updated", { server: "*" }).Connect((event) => {
        const server = normalizeServerKey(event.serverId);
        const directory = eventDirectory(event);
        if (!server || !directory) return;
        const key = groupKey(server, directory);
        if (cache.has(key) || inFlight.has(key)) fetchOne(server, directory, true);
      });
    },
    stop() {
      active = false;
      epoch++;
      connection?.Disconnect();
      connection = undefined;
      pendingBatch?.cancel();
      pendingBatch = undefined;
      queued.clear();
      inFlight.clear();
      stale.clear();
      cache.clear();
    },
  };
}
