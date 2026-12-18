import { isListed, isRecord, normalizeServerKey, type SessionRecord, type Snapshot } from "./model";
import { NOT_FOUND, type ServerApi } from "./server-api";

type Phase = "initial" | "backfill" | "done" | "initial-failed" | "backfill-failed";

type ServerSync = {
  phase: Phase;
  available: boolean;
  eventError: boolean;
  locating?: string;
  readonly previous: readonly SessionRecord[];
  readonly loaded: Map<string, SessionRecord>;
  readonly changed: Map<string, SessionRecord | null>;
  readonly versions: Map<string, number>;
};

/** The root session the window shows, resolved through subagent parents. */
export type CurrentSession = {
  readonly server: string;
  readonly id: string;
  readonly directory: string;
  readonly projectID?: string;
};

export type SessionStore = {
  /** Starts loading every listed server and following its session events. */
  activate(): void;
  /** Stops following events; responses still in flight are dropped. The last snapshots stay cached. */
  deactivate(): void;
  refresh(): void;
  /** Cached snapshots of the listed servers, in the host's server order. */
  snapshots(): ReadonlyMap<string, Snapshot>;
  /** Changes whenever `snapshots` or a loading state does. */
  version(): number;
  initialLoading(): boolean;
  backfilling(): boolean;
  loading(): boolean;
  failed(): boolean;
  backfillFailed(): boolean;
  /** The session may still arrive from a page or a lookup in flight. */
  loadingSession(server: string, sessionID: string): boolean;
  update(server: string, session: SessionRecord): void;
  remove(server: string, sessionID: string): void;
};

const REMOVED_EVENTS = ["session.deleted", "session.archived"];
const CHANGED_EVENTS = [
  "session.created",
  "session.renamed",
  "session.moved",
  "session.unarchived",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
];
const MAX_PARENT_DEPTH = 32;

export function isServerAvailable(Servers: ServersService, key: string): boolean {
  const info = Servers.List().find((item) => item.key === key);
  const health = Servers.Health(key);
  return info?.state === "ready" && health?.healthy !== false && health?.incompatible !== true;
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

function eventSessionID(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const nested = isRecord(data.data) ? data.data.sessionID : undefined;
  const id = data.sessionID ?? nested;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export function createSessionStore(
  ctx: WindowContext,
  api: ServerApi,
  deps: { currentSession(): CurrentSession | undefined; notify(): void },
): SessionStore {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");

  const snapshots = new Map<string, Snapshot>();
  const syncs = new Map<string, ServerSync>();
  let connections: Connection[] = [];
  let active = false;
  let version = 0;
  let pendingNotify: TaskHandle | undefined;
  let pendingReconcile: TaskHandle | undefined;

  // Event bursts and page loops land in one redraw.
  function changed(): void {
    version++;
    pendingNotify ??= task.defer(() => {
      pendingNotify = undefined;
      deps.notify();
    });
  }

  function listedKeys(): string[] {
    return Servers.List().map((server) => server.key);
  }

  function updateSnapshot(server: string, sessionID: string, session: SessionRecord | null): void {
    const snapshot = snapshots.get(server);
    if (!snapshot) return;
    const index = snapshot.sessions.findIndex((item) => item.id === sessionID);
    if (index === -1 && !session) return;
    const sessions = [...snapshot.sessions];
    if (!session) sessions.splice(index, 1);
    else if (index === -1) sessions.push(session);
    else sessions[index] = session;
    snapshots.set(server, { ...snapshot, sessions });
    changed();
  }

  function invalidate(sync: ServerSync, sessionID: string): number {
    const next = (sync.versions.get(sessionID) ?? 0) + 1;
    sync.versions.set(sessionID, next);
    return next;
  }

  function applyChange(server: string, sync: ServerSync, sessionID: string, session: SessionRecord | null): void {
    const visible = session && isListed(session) ? session : null;
    sync.changed.set(sessionID, visible);
    updateSnapshot(server, sessionID, visible);
  }

  function locateCurrent(server: string, sync: ServerSync, visible: ReadonlyMap<string, SessionRecord>): void {
    const current = deps.currentSession();
    if (current?.server !== server || visible.has(current.id) || sync.versions.has(current.id)) return;
    const sessionID = current.id;
    sync.locating = sessionID;
    void api.getSession(server, sessionID).then((res) => {
      if (syncs.get(server) !== sync) return;
      // Pages or events that arrived after the lookup began take precedence.
      if (res.ok && !sync.versions.has(sessionID) && !sync.loaded.has(sessionID)) {
        applyChange(server, sync, sessionID, res.value);
      }
      sync.locating = undefined;
      changed();
    });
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
    let isFirst = true;
    const seenCursors = new Set<string>();
    for (;;) {
      for (const session of page.sessions) sync.loaded.set(session.id, session);
      const cursor = page.next && !seenCursors.has(page.next) ? page.next : undefined;
      if (cursor) seenCursors.add(cursor);
      // Keep older cached pages until a complete refresh can replace them.
      const visible = new Map((cursor ? sync.previous : []).map((session) => [session.id, session]));
      for (const [sessionID, session] of sync.loaded) visible.set(sessionID, session);
      for (const [sessionID, session] of sync.changed) {
        if (session) visible.set(sessionID, session);
        else visible.delete(sessionID);
      }
      snapshots.set(server, { sessions: [...visible.values()], projects: projects.value });
      if (isFirst && cursor) locateCurrent(server, sync, visible);
      isFirst = false;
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
      eventError: false,
      previous: snapshots.get(server)?.sessions ?? [],
      loaded: new Map(),
      changed: new Map(),
      versions: new Map(),
    };
    syncs.set(server, sync);
    changed();
    if (available) void load(server, sync);
  }

  function reconcile(): void {
    const listed = new Set(listedKeys());
    for (const server of [...snapshots.keys()]) {
      if (!listed.has(server)) snapshots.delete(server);
    }
    for (const server of [...syncs.keys()]) {
      if (!listed.has(server)) syncs.delete(server);
    }
    for (const server of listed) {
      const sync = syncs.get(server);
      const available = isServerAvailable(Servers, server);
      if (!sync || (available && !sync.available)) start(server);
      else if (!available && sync.available) {
        // Responses in flight from a server that went away no longer count.
        syncs.set(server, { ...sync, available: false, phase: "initial-failed", locating: undefined });
      }
    }
    changed();
  }

  function onRemoved(event: ServerEvent): void {
    const server = normalizeServerKey(event.serverId);
    const sessionID = eventSessionID(event.data);
    const sync = server ? syncs.get(server) : undefined;
    if (!server || !sessionID || !sync) return;
    invalidate(sync, sessionID);
    applyChange(server, sync, sessionID, null);
  }

  function onChanged(event: ServerEvent): void {
    const server = normalizeServerKey(event.serverId);
    const sessionID = eventSessionID(event.data);
    const sync = server ? syncs.get(server) : undefined;
    if (!server || !sessionID || !sync) return;
    const expected = invalidate(sync, sessionID);
    void api.getSession(server, sessionID).then((res) => {
      if (syncs.get(server) !== sync || sync.versions.get(sessionID) !== expected) return;
      if (res.ok) {
        applyChange(server, sync, sessionID, res.value);
      } else if (res.status === NOT_FOUND) {
        applyChange(server, sync, sessionID, null);
      } else {
        sync.eventError = true;
        changed();
      }
    });
  }

  function startAll(): void {
    syncs.clear();
    for (const server of listedKeys()) start(server);
  }

  function phases(): Phase[] {
    return listedKeys().map((server) => syncs.get(server)?.phase ?? "initial");
  }

  return {
    activate() {
      if (active) return;
      active = true;
      // Subscribing to each event type keeps streaming `session.*` deltas out of this plugin.
      for (const type of REMOVED_EVENTS) {
        connections.push(Server.OnEvent(type, { server: "*" }).Connect(onRemoved));
      }
      for (const type of CHANGED_EVENTS) {
        connections.push(Server.OnEvent(type, { server: "*" }).Connect(onChanged));
      }
      connections.push(
        Servers.Changed.Connect(() => {
          pendingReconcile ??= task.defer(() => {
            pendingReconcile = undefined;
            if (active) reconcile();
          });
        }),
      );
      startAll();
    },
    deactivate() {
      if (!active) return;
      active = false;
      for (const connection of connections) connection.Disconnect();
      connections = [];
      pendingReconcile?.cancel();
      pendingReconcile = undefined;
      pendingNotify?.cancel();
      pendingNotify = undefined;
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
    initialLoading: () => phases().includes("initial"),
    backfilling: () => phases().includes("backfill"),
    loading: () => phases().some((phase) => phase === "initial" || phase === "backfill"),
    failed: () =>
      listedKeys().some((server) => {
        const sync = syncs.get(server);
        return sync?.phase === "initial-failed" || sync?.eventError === true;
      }),
    backfillFailed: () => phases().includes("backfill-failed"),
    loadingSession(server, sessionID) {
      const sync = syncs.get(server);
      if (!sync) return listedKeys().includes(server);
      return sync.phase === "initial" || sync.phase === "backfill" || sync.locating === sessionID;
    },
    update(server, session) {
      const sync = syncs.get(server);
      if (!sync) {
        updateSnapshot(server, session.id, isListed(session) ? session : null);
        return;
      }
      invalidate(sync, session.id);
      applyChange(server, sync, session.id, session);
    },
    remove(server, sessionID) {
      const sync = syncs.get(server);
      if (!sync) {
        updateSnapshot(server, sessionID, null);
        return;
      }
      invalidate(sync, sessionID);
      applyChange(server, sync, sessionID, null);
    },
  };
}
