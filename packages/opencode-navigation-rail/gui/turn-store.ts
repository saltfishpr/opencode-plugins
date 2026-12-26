import { buildRailTurns, createHistoryTurnsBuilder, mergeRailTurns, parseHistoryPage, type RailTurns } from "./turns";

const HISTORY_PAGE_LIMIT = 200;
// Safety bound for unusually long sessions: 200 pages * 200 messages = 40,000 messages.
const HISTORY_MAX_PAGES = 200;
const HISTORY_TIMEOUT_SECONDS = 60;

export type TurnStoreSnapshot =
  { readonly status: "loading" } | { readonly status: "ready"; readonly turns: RailTurns; readonly version: number };

export interface TurnStore {
  /** Called during render for a visible session: reuses matching key or cancels prior work and starts loading. */
  sync(sessionId: string, server?: string): TurnStoreSnapshot;
  /** Called when leaving a session (empty sessionId / Home): cancels in-flight work and resets to idle. */
  leave(): void;
  /** Reads ready turns for the current session without starting a load (used by keyboard navigation). */
  current(sessionId: string): RailTurns | undefined;
  dispose(): void;
}

interface HistorySessionTarget {
  readonly key: string;
  readonly sessionId: string;
  readonly server?: string;
}

type SettledHistoryState = HistorySessionTarget &
  ({ readonly status: "ready"; readonly turns: RailTurns } | { readonly status: "error" });

type HistoryState =
  { readonly status: "idle" } | (HistorySessionTarget & { readonly status: "loading" }) | SettledHistoryState;

function makeSessionKey(sessionId: string, server?: string): string {
  return `${server ?? ""}\0${sessionId}`;
}

export function createTurnStore(ctx: WindowContext, onChange: () => void): TurnStore {
  const Timeline = ctx.GetService("Timeline");
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");

  let state: HistoryState = { status: "idle" };
  let seq = 0;
  let activeTask: TaskHandle | undefined;
  let mergedCache: RailTurns | undefined;
  let version = 0;
  let disposed = false;

  function cancelActiveTask(): void {
    const current = activeTask;
    activeTask = undefined;
    current?.cancel();
  }

  function clearActiveTask(currentSeq: number): void {
    if (currentSeq === seq) {
      activeTask = undefined;
    }
  }

  function resetToIdle(): void {
    if (state.status === "idle" && activeTask === undefined && mergedCache === undefined) return;
    seq++;
    cancelActiveTask();
    mergedCache = undefined;
    state = { status: "idle" };
  }

  function isStale(currentSeq: number): boolean {
    return disposed || task.signal.aborted || currentSeq !== seq;
  }

  function notify(): void {
    if (!disposed) onChange();
  }

  function finishError(key: string, sessionId: string, server: string | undefined, currentSeq: number): void {
    if (isStale(currentSeq)) return;
    state = { status: "error", key, sessionId, server };
    mergedCache = undefined;
    notify();
  }

  async function loadHistory(
    sessionId: string,
    server: string | undefined,
    key: string,
    currentSeq: number,
  ): Promise<void> {
    try {
      const builder = createHistoryTurnsBuilder();
      const encodedSession = Server.EncodeUri(sessionId);
      const seenCursors = new Set<string>();
      const requestOptions: ServerRequestOptions = server
        ? { server, timeout: HISTORY_TIMEOUT_SECONDS }
        : { timeout: HISTORY_TIMEOUT_SECONDS };
      let path = `/api/session/${encodedSession}/message?limit=${HISTORY_PAGE_LIMIT}&order=asc`;
      let pagesLoaded = 0;

      while (pagesLoaded < HISTORY_MAX_PAGES) {
        const res = await Server.RequestAsync("GET", path, undefined, requestOptions);
        if (isStale(currentSeq)) return;
        const page = res.ok ? parseHistoryPage(res.json) : null;
        if (page === null) {
          finishError(key, sessionId, server, currentSeq);
          return;
        }

        for (const item of page.items) builder.add(item);
        pagesLoaded++;

        const cursor = page.nextCursor;
        if (cursor === undefined || seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
        path = `/api/session/${encodedSession}/message?limit=${HISTORY_PAGE_LIMIT}&cursor=${Server.EncodeUri(cursor)}`;
      }

      if (isStale(currentSeq)) return;
      state = { status: "ready", key, sessionId, server, turns: builder.build() };
      mergedCache = undefined;
      notify();
    } catch {
      finishError(key, sessionId, server, currentSeq);
    } finally {
      clearActiveTask(currentSeq);
    }
  }

  function beginLoad(sessionId: string, server?: string): void {
    const key = makeSessionKey(sessionId, server);
    const currentSeq = ++seq;
    cancelActiveTask();
    mergedCache = undefined;
    state = { status: "loading", key, sessionId, server };
    // Defer before spawning so a task canceled synchronously during render never starts a request.
    activeTask = task.defer(() => {
      if (isStale(currentSeq)) {
        clearActiveTask(currentSeq);
        return;
      }
      activeTask = task.spawn(async () => {
        await loadHistory(sessionId, server, key, currentSeq);
      });
    });
  }

  function buildMerged(current: SettledHistoryState): RailTurns {
    const live = buildRailTurns(Timeline.Turns(current.sessionId));
    const next = current.status === "ready" ? mergeRailTurns(current.turns, live) : live;
    mergedCache = next;
    version++;
    return next;
  }

  const timelineConn = Timeline.Changed.Connect(() => {
    if (disposed || mergedCache === undefined) return;
    mergedCache = undefined;
    notify();
  });

  const routedConn = Sessions.RoutedChanged.Connect((routed) => {
    if (disposed || state.status === "idle") return;
    if (routed?.id === state.sessionId && (state.server === undefined || routed.serverId === state.server)) return;
    const wasLoading = state.status === "loading";
    resetToIdle();
    if (wasLoading) {
      notify();
    }
  });

  const connectedConn = Server.Connected.Connect((connected) => {
    if (disposed || !connected || state.status !== "error") return;
    beginLoad(state.sessionId, state.server);
    notify();
  });

  return {
    sync(sessionId, server) {
      const key = makeSessionKey(sessionId, server);
      if (state.status === "idle" || state.key !== key) {
        beginLoad(sessionId, server);
        return { status: "loading" };
      }
      if (state.status === "loading") {
        return { status: "loading" };
      }
      const turns = mergedCache ?? buildMerged(state);
      return { status: "ready", turns, version };
    },
    leave() {
      resetToIdle();
    },
    current(sessionId) {
      if ((state.status === "ready" || state.status === "error") && state.sessionId === sessionId) {
        return mergedCache ?? buildMerged(state);
      }
      return undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      seq++;
      cancelActiveTask();
      timelineConn.Disconnect();
      routedConn.Disconnect();
      connectedConn.Disconnect();
    },
  };
}
