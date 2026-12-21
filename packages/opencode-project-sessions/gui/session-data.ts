import {
  entryKey,
  groupKey,
  isRecord,
  isServerAvailable,
  normalizeServerKey,
  type SessionRecord,
  type Snapshot,
} from "./model";
import type { ServerApi } from "./server-api";

export type DataChangeKind = "structure" | "meta";
export type SessionStatusLabel = "approval" | "input" | "working";
export type BranchItem = { readonly server: string; readonly directory: string };

export type SyncStatus = {
  readonly initialLoading: boolean;
  readonly backfilling: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly backfillFailed: boolean;
};

export type SessionData = {
  /** Starts loading every listed server and subscribing to host/server events. */
  activate(): void;
  /** Cancels in-flight server loads and VCS fetches, and disconnects all event subscriptions. */
  deactivate(): void;
  /** Reloads all listed servers and clears VCS failure cooldowns. */
  refresh(): void;
  /** Cached snapshots of the listed servers, in the host's server order. */
  snapshots(): ReadonlyMap<string, Snapshot>;
  /** Aggregated loading and failure state across all listed servers. */
  syncStatus(): SyncStatus;
  /** Increments only when snapshots, projects, server availability/order, or sync phase change. */
  structureVersion(): number;
  /** Increments only when branch cache or session status changes. */
  metaVersion(): number;
  removeSession(server: string, sessionID: string): void;
  /** Most urgent status reported by the host, falling back to server timestamps. */
  status(server: string, session: SessionRecord): SessionStatusLabel | undefined;
  /** Cached branch of `directory` on `server`, or `undefined` when unknown or outside Git. */
  branch(server: string, directory: string): string | undefined;
  /** Schedules bounded background fetches for uncached directories. */
  prefetchBranches(items: readonly BranchItem[]): void;
};

type Phase = "initial" | "backfill" | "done" | "initial-failed" | "backfill-failed";

type ServerSync = {
  phase: Phase;
  available: boolean;
  loadTask: TaskHandle | undefined;
  readonly previous: readonly SessionRecord[];
  readonly loaded: Map<string, SessionRecord>;
  readonly removed: Set<string>;
};

const VCS_MAX_CONCURRENCY = 6;
const VCS_RETRY_COOLDOWN_MS = 30_000;
const META_THROTTLE_SECONDS = 0.08;

type BranchUpdatedData = {
  readonly branch?: string;
  readonly eventLocation?: { readonly directory?: string };
};

function eventDirectory(event: ServerEvent<BranchUpdatedData>): string | undefined {
  const data: unknown = event.data;
  const nested = isRecord(data) && isRecord(data.eventLocation) ? data.eventLocation.directory : undefined;
  const directory = nested ?? event.directory;
  return typeof directory === "string" && directory !== "" ? directory : undefined;
}

function eventBranch(event: ServerEvent<BranchUpdatedData>): string | null {
  const data: unknown = event.data;
  return isRecord(data) && typeof data.branch === "string" && data.branch !== "" ? data.branch : null;
}

export function createSessionData(
  ctx: WindowContext,
  api: ServerApi,
  onChange: (kind: DataChangeKind) => void,
): SessionData {
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const System = ctx.GetService("System");

  const snapshots = new Map<string, Snapshot>();
  const syncs = new Map<string, ServerSync>();
  let serverOrder = "";

  // `null` caches a checked non-Git directory so scrolling does not refetch it.
  const branchCache = new Map<string, string | null>();
  const branchRetryAt = new Map<string, number>();
  const branchEventVersion = new Map<string, number>();
  const branchTasks = new Map<string, TaskHandle>();
  const branchQueue = new Map<string, BranchItem>();

  const seenStatus = new Map<string, string>();

  let serversConn: Connection | undefined;
  let connectedConn: Connection | undefined;
  let sessionsConn: Connection | undefined;
  let branchConn: Connection | undefined;

  let pendingReconcile: TaskHandle | undefined;
  let pendingStructure: TaskHandle | undefined;
  let pendingMeta: TaskHandle | undefined;
  let pendingBranchPump: TaskHandle | undefined;

  let active = false;
  let epoch = 0;
  let structureVer = 0;
  let metaVer = 0;

  function listedKeys(): string[] {
    return Servers.List().map((server) => server.key);
  }

  function markStructure(): void {
    structureVer++;
    if (!active) return;
    pendingStructure ??= task.defer(() => {
      pendingStructure = undefined;
      if (active) onChange("structure");
    });
  }

  function markMeta(): void {
    metaVer++;
    if (!active) return;
    pendingMeta ??= task.delay(META_THROTTLE_SECONDS, () => {
      pendingMeta = undefined;
      if (active) onChange("meta");
    });
  }

  function cancelLoad(sync: ServerSync | undefined): void {
    if (!sync?.loadTask) return;
    const handle = sync.loadTask;
    sync.loadTask = undefined;
    handle.cancel();
  }

  function cancelBranchesForServer(server: string): void {
    const prefix = `${server}\0`;
    for (const [key, handle] of branchTasks) {
      if (key.startsWith(prefix)) {
        branchTasks.delete(key);
        handle.cancel();
      }
    }
    for (const key of branchQueue.keys()) {
      if (key.startsWith(prefix)) branchQueue.delete(key);
    }
    for (const key of branchCache.keys()) {
      if (key.startsWith(prefix)) branchCache.delete(key);
    }
    for (const key of branchRetryAt.keys()) {
      if (key.startsWith(prefix)) branchRetryAt.delete(key);
    }
    for (const key of branchEventVersion.keys()) {
      if (key.startsWith(prefix)) branchEventVersion.delete(key);
    }
  }

  function scheduleBranchPump(): void {
    if (!active) return;
    pendingBranchPump ??= task.defer(() => {
      pendingBranchPump = undefined;
      if (active) pumpBranches();
    });
  }

  function fetchBranch(key: string, item: BranchItem): void {
    const token = epoch;
    const eventVersion = branchEventVersion.get(key) ?? 0;
    const handle = task.spawn(async () => {
      try {
        const res = await api.getVcsBranch(item.server, item.directory);
        if (!active || token !== epoch) return;
        branchTasks.delete(key);
        if ((branchEventVersion.get(key) ?? 0) !== eventVersion) {
          pumpBranches();
          return;
        }
        if (res.ok) {
          branchRetryAt.delete(key);
          const prev = branchCache.get(key) ?? null;
          branchCache.set(key, res.value);
          if (prev !== res.value) markMeta();
        } else {
          branchRetryAt.set(key, System.Now() + VCS_RETRY_COOLDOWN_MS);
        }
        pumpBranches();
      } catch {
        if (!active || token !== epoch) return;
        branchTasks.delete(key);
        if ((branchEventVersion.get(key) ?? 0) === eventVersion) {
          branchRetryAt.set(key, System.Now() + VCS_RETRY_COOLDOWN_MS);
        }
        pumpBranches();
      }
    });
    branchTasks.set(key, handle);
  }

  function pumpBranches(): void {
    const now = System.Now();
    while (active && branchTasks.size < VCS_MAX_CONCURRENCY && branchQueue.size > 0) {
      const next = branchQueue.entries().next();
      if (next.done) break;
      const [key, item] = next.value;
      branchQueue.delete(key);
      if (branchTasks.has(key)) continue;
      if (!isServerAvailable(Servers, item.server)) continue;
      if (branchCache.has(key) || (branchRetryAt.get(key) ?? 0) > now) continue;
      fetchBranch(key, item);
    }
  }

  function queueBranch(item: BranchItem): void {
    if (!active || !isServerAvailable(Servers, item.server)) return;
    const key = groupKey(item.server, item.directory);
    if (branchTasks.has(key)) return;
    if (branchCache.has(key) || (branchRetryAt.get(key) ?? 0) > System.Now()) return;
    branchQueue.set(key, item);
    scheduleBranchPump();
  }

  async function loadServer(server: string, sync: ServerSync): Promise<void> {
    const alive = () => active && syncs.get(server) === sync;
    try {
      const [projects, first] = await Promise.all([
        api.listProjects(server),
        api.listSessions(server, { archived: false }),
      ]);
      if (!alive()) return;
      if (!projects.ok || !first.ok) {
        sync.phase = "initial-failed";
        markStructure();
        return;
      }
      const res = await api.paginateSessions(
        server,
        { archived: false },
        (page, hasMore) => {
          if (!alive()) return false;
          for (const session of page.sessions) sync.loaded.set(session.id, session);
          // Keep older cached pages until a complete refresh can replace them.
          const visible = new Map((hasMore ? sync.previous : []).map((session) => [session.id, session]));
          for (const [sessionID, session] of sync.loaded) visible.set(sessionID, session);
          for (const sessionID of sync.removed) visible.delete(sessionID);
          snapshots.set(server, { sessions: [...visible.values()], projects: projects.value });
          sync.phase = hasMore ? "backfill" : "done";
          markStructure();
          return true;
        },
        first.value,
      );
      if (!alive()) return;
      if (!res.ok) {
        sync.phase = "backfill-failed";
        markStructure();
      }
    } finally {
      if (syncs.get(server) === sync) sync.loadTask = undefined;
    }
  }

  function startServer(server: string): void {
    cancelLoad(syncs.get(server));
    const available = isServerAvailable(Servers, server);
    const sync: ServerSync = {
      phase: available ? "initial" : "initial-failed",
      available,
      loadTask: undefined,
      previous: snapshots.get(server)?.sessions ?? [],
      loaded: new Map(),
      removed: new Set(),
    };
    syncs.set(server, sync);
    if (available) {
      // Defer before spawning so a task canceled synchronously never starts a request.
      sync.loadTask = task.defer(() => {
        if (!active || syncs.get(server) !== sync) return;
        sync.loadTask = task.spawn(async () => {
          await loadServer(server, sync);
        });
      });
    }
  }

  function reconcile(): void {
    const keys = listedKeys();
    const listed = new Set(keys);
    const nextOrder = keys.join("\0");
    let dirty = nextOrder !== serverOrder;
    serverOrder = nextOrder;

    for (const server of snapshots.keys()) {
      if (!listed.has(server)) {
        snapshots.delete(server);
        dirty = true;
      }
    }
    for (const [server, sync] of syncs) {
      if (!listed.has(server)) {
        cancelLoad(sync);
        cancelBranchesForServer(server);
        syncs.delete(server);
        dirty = true;
      }
    }
    for (const server of listed) {
      const sync = syncs.get(server);
      const available = isServerAvailable(Servers, server);
      if (!sync || (available && !sync.available)) {
        cancelBranchesForServer(server);
        startServer(server);
        dirty = true;
      } else if (!available && sync.available) {
        cancelLoad(sync);
        cancelBranchesForServer(server);
        syncs.set(server, { ...sync, available: false, phase: "initial-failed", loadTask: undefined });
        dirty = true;
      }
    }
    if (dirty) markStructure();
  }

  function startAll(): void {
    for (const sync of syncs.values()) cancelLoad(sync);
    syncs.clear();
    const keys = listedKeys();
    const listed = new Set(keys);
    serverOrder = keys.join("\0");
    for (const server of snapshots.keys()) {
      if (!listed.has(server)) snapshots.delete(server);
    }
    branchRetryAt.clear();
    for (const server of keys) startServer(server);
    markStructure();
  }

  function onSessionChanged(session: Session): void {
    // Subagent sessions are no longer aggregated into root rows.
    if (session.parentId) return;
    const signature = `${session.status ?? ""}|${session.busy}`;
    const key = entryKey(normalizeServerKey(session.serverId) ?? "local", session.id);
    if (seenStatus.get(key) === signature) return;
    seenStatus.set(key, signature);
    markMeta();
  }

  function onBranchUpdated(event: ServerEvent<BranchUpdatedData>): void {
    if (event.type !== "vcs.branch.updated") return;
    const server = normalizeServerKey(event.serverId);
    const directory = eventDirectory(event);
    if (!server || !directory) return;
    const key = groupKey(server, directory);
    const branch = eventBranch(event);
    branchRetryAt.delete(key);
    branchQueue.delete(key);
    branchEventVersion.set(key, (branchEventVersion.get(key) ?? 0) + 1);
    const previous = branchCache.get(key);
    branchCache.set(key, branch);
    if (previous !== branch) markMeta();
  }

  return {
    activate() {
      if (active) return;
      active = true;
      epoch++;
      serversConn = Servers.Changed.Connect(() => {
        pendingReconcile ??= task.defer(() => {
          pendingReconcile = undefined;
          if (active) reconcile();
        });
      });
      connectedConn = Server.Connected.Connect((connected) => {
        if (!connected || !active) return;
        branchRetryAt.clear();
        pendingReconcile ??= task.defer(() => {
          pendingReconcile = undefined;
          if (active) reconcile();
        });
      });
      sessionsConn = Sessions.Changed.Connect(onSessionChanged);
      branchConn = Server.OnEvent<BranchUpdatedData>("vcs.branch.updated", { server: "*" }).Connect(onBranchUpdated);
      startAll();
    },

    deactivate() {
      active = false;
      epoch++;
      pendingReconcile?.cancel();
      pendingReconcile = undefined;
      pendingStructure?.cancel();
      pendingStructure = undefined;
      pendingMeta?.cancel();
      pendingMeta = undefined;
      pendingBranchPump?.cancel();
      pendingBranchPump = undefined;

      serversConn?.Disconnect();
      serversConn = undefined;
      connectedConn?.Disconnect();
      connectedConn = undefined;
      sessionsConn?.Disconnect();
      sessionsConn = undefined;
      branchConn?.Disconnect();
      branchConn = undefined;

      for (const sync of syncs.values()) cancelLoad(sync);
      syncs.clear();

      for (const handle of branchTasks.values()) handle.cancel();
      branchTasks.clear();
      branchQueue.clear();
      branchRetryAt.clear();
      branchEventVersion.clear();
      branchCache.clear();
      seenStatus.clear();
    },

    refresh() {
      if (active) startAll();
    },

    snapshots() {
      const result = new Map<string, Snapshot>();
      for (const server of listedKeys()) {
        const snapshot = snapshots.get(server);
        if (snapshot) result.set(server, snapshot);
      }
      return result;
    },

    syncStatus() {
      let initialLoading = false;
      let backfilling = false;
      let failed = false;
      let backfillFailed = false;
      for (const server of Servers.List()) {
        const phase = syncs.get(server.key)?.phase ?? "initial";
        if (phase === "initial") initialLoading = true;
        else if (phase === "backfill") backfilling = true;
        else if (phase === "initial-failed") failed = true;
        else if (phase === "backfill-failed") backfillFailed = true;
      }
      return {
        initialLoading,
        backfilling,
        loading: initialLoading || backfilling,
        failed,
        backfillFailed,
      };
    },

    structureVersion: () => structureVer,
    metaVersion: () => metaVer,

    removeSession(server, sessionID) {
      const sync = syncs.get(server);
      if (sync) {
        sync.removed.add(sessionID);
        sync.loaded.delete(sessionID);
      }
      const snapshot = snapshots.get(server);
      if (!snapshot) return;
      const index = snapshot.sessions.findIndex((item) => item.id === sessionID);
      if (index === -1) return;
      const sessions = [...snapshot.sessions];
      sessions.splice(index, 1);
      snapshots.set(server, { ...snapshot, sessions });
      markStructure();
    },

    status(server, record) {
      const own = Sessions.Get(record.id, server);
      if (own) {
        if (own.status === "waiting-permission") return "approval";
        if (own.status === "waiting-question") return "input";
        if (own.busy || own.status === "busy") return "working";
        return undefined;
      }
      // A session the app does not hold falls back to the timestamps the server reported.
      return (record.time.busy ?? 0) > (record.time.idle ?? 0) ? "working" : undefined;
    },

    branch: (server, directory) => branchCache.get(groupKey(server, directory)) ?? undefined,

    prefetchBranches(items) {
      if (!active) return;
      for (const item of items) queueBranch(item);
    },
  };
}
