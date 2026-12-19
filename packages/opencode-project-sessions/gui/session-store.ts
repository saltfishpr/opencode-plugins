import { normalizeServerKey, type SessionRecord, type Snapshot } from "./model";
import type { ServerApi } from "./server-api";

type Phase = "initial" | "backfill" | "done" | "initial-failed" | "backfill-failed";

type ServerSync = {
  phase: Phase;
  available: boolean;
  readonly previous: readonly SessionRecord[];
  readonly loaded: Map<string, SessionRecord>;
  readonly removed: Set<string>;
};

/** The root session the window shows, resolved through subagent parents. */
export type CurrentSession = {
  readonly server: string;
  readonly id: string;
  readonly directory: string;
  readonly projectID?: string;
};

export type SyncStatus = {
  readonly initialLoading: boolean;
  readonly backfilling: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly backfillFailed: boolean;
};

export type SessionStore = {
  /** Starts loading every listed server and watching the server list. */
  activate(): void;
  /** Stops watching servers; responses still in flight are dropped. The last snapshots stay cached. */
  deactivate(): void;
  refresh(): void;
  /** Cached snapshots of the listed servers, in the host's server order. */
  snapshots(): ReadonlyMap<string, Snapshot>;
  /** Changes whenever `snapshots` or a loading state does. */
  version(): number;
  /** Aggregated loading and failure state across all listed servers. */
  syncStatus(): SyncStatus;
  remove(server: string, sessionID: string): void;
};

const MAX_PARENT_DEPTH = 32;

export function isServerReady(info: ServerInfo | undefined, health: ServerHealth | null | undefined): boolean {
  return info?.state === "ready" && health?.healthy !== false && health?.incompatible !== true;
}

export function isServerAvailable(Servers: ServersService, key: string): boolean {
  return isServerReady(
    Servers.List().find((item) => item.key === key),
    Servers.Health(key),
  );
}

export function resolveCurrentSession(Sessions: SessionsService): CurrentSession | undefined {
  const routed = Sessions.Routed();
  if (!routed) return undefined;
  const server = normalizeServerKey(routed.serverId) ?? "local";
  let id = routed.id;
  let directory = routed.directory;
  let projectID = routed.projectId;
  let parent = routed.parentId;
  for (let depth = 0; parent && depth < MAX_PARENT_DEPTH; depth++) {
    id = parent;
    const ancestor = Sessions.Get(parent, server);
    if (!ancestor) break;
    directory = ancestor.directory;
    projectID = ancestor.projectId;
    parent = ancestor.parentId;
  }
  return { server, id, directory, projectID };
}

export function createSessionStore(ctx: WindowContext, api: ServerApi, notify: () => void): SessionStore {
  const Servers = ctx.GetService("Servers");

  const snapshots = new Map<string, Snapshot>();
  const syncs = new Map<string, ServerSync>();
  let serversConn: Connection | undefined;
  let active = false;
  let version = 0;
  let pendingNotify: TaskHandle | undefined;
  let pendingReconcile: TaskHandle | undefined;

  // Page bursts and server updates land in one redraw while active.
  function changed(): void {
    version++;
    if (!active) return;
    pendingNotify ??= task.defer(() => {
      pendingNotify = undefined;
      notify();
    });
  }

  function listedKeys(): string[] {
    return Servers.List().map((server) => server.key);
  }

  async function load(server: string, sync: ServerSync): Promise<void> {
    const alive = () => syncs.get(server) === sync;
    const [projects, first] = await Promise.all([
      api.listProjects(server),
      api.listSessions(server, { archived: false }),
    ]);
    if (!alive()) return;
    if (!projects.ok || !first.ok) {
      sync.phase = "initial-failed";
      changed();
      return;
    }
    let page = first.value;
    const seenCursors = new Set<string>();
    for (;;) {
      for (const session of page.sessions) sync.loaded.set(session.id, session);
      const cursor = page.next && !seenCursors.has(page.next) ? page.next : undefined;
      if (cursor) seenCursors.add(cursor);
      // Keep older cached pages until a complete refresh can replace them.
      const visible = new Map((cursor ? sync.previous : []).map((session) => [session.id, session]));
      for (const [sessionID, session] of sync.loaded) visible.set(sessionID, session);
      for (const sessionID of sync.removed) visible.delete(sessionID);
      snapshots.set(server, { sessions: [...visible.values()], projects: projects.value });
      sync.phase = cursor ? "backfill" : "done";
      changed();
      if (!cursor) return;
      const next = await api.listSessions(server, { archived: false, cursor });
      if (!alive()) return;
      if (!next.ok) {
        sync.phase = "backfill-failed";
        changed();
        return;
      }
      page = next.value;
    }
  }

  function start(server: string): void {
    const available = isServerAvailable(Servers, server);
    const sync: ServerSync = {
      phase: available ? "initial" : "initial-failed",
      available,
      previous: snapshots.get(server)?.sessions ?? [],
      loaded: new Map(),
      removed: new Set(),
    };
    syncs.set(server, sync);
    changed();
    if (available) void load(server, sync);
  }

  function reconcile(): void {
    const listed = new Set(listedKeys());
    for (const server of snapshots.keys()) {
      if (!listed.has(server)) snapshots.delete(server);
    }
    for (const server of syncs.keys()) {
      if (!listed.has(server)) syncs.delete(server);
    }
    for (const server of listed) {
      const sync = syncs.get(server);
      const available = isServerAvailable(Servers, server);
      if (!sync || (available && !sync.available)) start(server);
      else if (!available && sync.available) {
        // Responses in flight from a server that went away no longer count.
        syncs.set(server, { ...sync, available: false, phase: "initial-failed" });
      }
    }
    changed();
  }

  function startAll(): void {
    syncs.clear();
    for (const server of listedKeys()) start(server);
  }

  return {
    activate() {
      if (active) return;
      active = true;
      serversConn = Servers.Changed.Connect(() => {
        pendingReconcile ??= task.defer(() => {
          pendingReconcile = undefined;
          if (active) reconcile();
        });
      });
      startAll();
    },
    deactivate() {
      pendingReconcile?.cancel();
      pendingReconcile = undefined;
      pendingNotify?.cancel();
      pendingNotify = undefined;
      if (!active) return;
      active = false;
      serversConn?.Disconnect();
      serversConn = undefined;
      syncs.clear();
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
    version: () => version,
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
    remove(server, sessionID) {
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
      changed();
    },
  };
}
