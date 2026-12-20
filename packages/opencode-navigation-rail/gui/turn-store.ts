import {
  buildRailTurns,
  createRailTurnMessagesBuilder,
  mergeRailTurns,
  parseHistoryPage,
  type RailTurns,
} from "./turns";

const HISTORY_PAGE_LIMIT = 200;
// Safety bound for unusually long sessions: 200 pages * 200 messages = 40,000 messages.
const HISTORY_MAX_PAGES = 200;
const HISTORY_TIMEOUT_SECONDS = 60;

export type TurnStoreSnapshot =
  { readonly status: "loading" } | { readonly status: "ready"; readonly turns: RailTurns; readonly version: number };

export interface TurnStore {
  /** 可见会话在 render 中调用：同 key 复用/返回；新会话取消旧任务并开始加载。 */
  sync(sessionId: string, server?: string): TurnStoreSnapshot;
  /** 离开会话（sessionId 为空/Home）时调用：取消在途任务并重置为 idle，避免返回后使用过期历史或触发幽灵重试。 */
  leave(): void;
  /** 无副作用读取当前会话已就绪的 RailTurns（供键盘 step/edge 导航使用）。 */
  current(sessionId: string): RailTurns | undefined;
  dispose(): void;
}

type HistoryState =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly key: string; readonly sessionId: string; readonly server?: string }
  | {
      readonly status: "ready";
      readonly key: string;
      readonly sessionId: string;
      readonly server?: string;
      readonly turns: RailTurns;
    }
  | { readonly status: "error"; readonly key: string; readonly sessionId: string; readonly server?: string };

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
      const builder = createRailTurnMessagesBuilder();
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

  function buildMerged(current: Extract<HistoryState, { status: "ready" | "error" }>): RailTurns {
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
