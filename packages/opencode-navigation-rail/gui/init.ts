import { renderNavigationRail } from "./rail";
import { buildRailTurns, createRailTurnMessagesBuilder, mergeRailTurns, type RailTurn, type RailTurns } from "./turns";

const plugin = require("@opencode/plugin");

// Mirror the chat panel's trailing inset from the window edge: 8 pt page inset when
// the side panel is closed, or side panel width + 8 pt row gap + 8 pt page inset.
const BASE_PANE_INSET_RIGHT = 8;
const SIDE_PANEL_INSET_RIGHT = 16;
const RAIL_OFFSET_X = 16;
const MIN_TURNS = 7;
const HISTORY_PAGE_LIMIT = 200;
// Safety bound for unusually long sessions: 200 pages * 200 messages = 40,000 messages.
const HISTORY_MAX_PAGES = 200;
const HISTORY_TIMEOUT_SECONDS = 60;

interface HistoryState {
  readonly sessionId: string;
  readonly locale: string;
  readonly status: "loading" | "ready" | "error";
  readonly turns?: RailTurns;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export default plugin.defineWindow((ctx) => {
  const Timeline = ctx.GetService("Timeline");
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Composer = ctx.GetService("Composer");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal<[]>();
  let cachedTurns: (RailTurns & { sessionId: string; locale: string; historyKey: string }) | undefined;
  let turnsVersion = 0;
  let history: HistoryState | undefined;
  let historySeq = 0;
  let historyReadyVersion = 0;
  let historyTask: TaskHandle | undefined;

  function invalidateTurns(): void {
    if (cachedTurns === undefined) return;
    cachedTurns = undefined;
    changed.Fire();
  }

  const timelineConn = Timeline.Changed.Connect(invalidateTurns);
  const routedConn = Sessions.RoutedChanged.Connect(invalidateTurns);

  function startHistoryLoad(sessionId: string, locale: string): void {
    const seq = ++historySeq;
    historyTask?.cancel();
    history = { sessionId, locale, status: "loading" };
    historyTask = task.defer(() => {
      if (task.signal.aborted || seq !== historySeq) return;
      historyTask = task.spawn(async () => {
        await loadHistory(sessionId, locale, seq);
      });
    });
  }

  function finishHistoryError(sessionId: string, locale: string, seq: number): void {
    if (task.signal.aborted || seq !== historySeq) return;
    history = { sessionId, locale, status: "error" };
    historyReadyVersion++;
    cachedTurns = undefined;
    changed.Fire();
  }

  async function loadHistory(sessionId: string, locale: string, seq: number): Promise<void> {
    const builder = createRailTurnMessagesBuilder(I18n.T("turn.emptyPrompt"));
    const encodedSession = Server.EncodeUri(sessionId);
    let path = `/api/session/${encodedSession}/message?limit=${HISTORY_PAGE_LIMIT}&order=asc`;
    let pagesLoaded = 0;

    while (pagesLoaded < HISTORY_MAX_PAGES) {
      const res = await Server.RequestAsync("GET", path, undefined, { timeout: HISTORY_TIMEOUT_SECONDS });
      if (task.signal.aborted || seq !== historySeq) return;
      if (!res.ok || !isRecord(res.json) || !Array.isArray(res.json.data)) {
        finishHistoryError(sessionId, locale, seq);
        return;
      }

      for (const item of res.json.data) builder.add(item);
      pagesLoaded++;

      const cursor = isRecord(res.json.cursor) ? res.json.cursor.next : undefined;
      if (typeof cursor !== "string" || cursor === "") break;
      path = `/api/session/${encodedSession}/message?limit=${HISTORY_PAGE_LIMIT}&cursor=${Server.EncodeUri(cursor)}`;
    }

    if (task.signal.aborted || seq !== historySeq) return;
    history = { sessionId, locale, status: "ready", turns: builder.build() };
    historyReadyVersion++;
    cachedTurns = undefined;
    changed.Fire();
  }

  function ensureHistory(sessionId: string, locale: string): HistoryState {
    const current = history;
    if (
      current !== undefined &&
      current.sessionId === sessionId &&
      (current.status !== "ready" || current.locale === locale)
    ) {
      return current;
    }
    startHistoryLoad(sessionId, locale);
    return history as HistoryState;
  }

  function readTurns(sessionId: string): RailTurns {
    const locale = I18n.Locale().id;
    const historyKey = history?.sessionId === sessionId ? `${history.status}:${historyReadyVersion}` : "";
    if (
      cachedTurns?.sessionId !== sessionId ||
      cachedTurns.locale !== locale ||
      cachedTurns.historyKey !== historyKey
    ) {
      const live = buildRailTurns(Timeline.Turns(sessionId), I18n.T("turn.emptyPrompt"));
      const merged =
        history?.sessionId === sessionId && history.status === "ready" && history.turns !== undefined
          ? mergeRailTurns(history.turns, live)
          : live;
      cachedTurns = { sessionId, locale, historyKey, ...merged };
      turnsVersion++;
    }
    return cachedTurns;
  }

  function jumpToTurn(sessionId: string, turn: RailTurn): void {
    Timeline.ScrollToMessage(sessionId, turn.messageId);
  }

  function stepTurn(sessionId: string, direction: -1 | 1): void {
    const { turns, indexByMessage } = readTurns(sessionId);
    if (turns.length === 0) return;
    const activeMessage = Timeline.ActiveMessage();
    const currentIndex = activeMessage ? (indexByMessage.get(activeMessage) ?? -1) : -1;

    const targetIndex =
      currentIndex < 0
        ? direction < 0
          ? turns.length - 1
          : 0
        : Math.max(0, Math.min(turns.length - 1, currentIndex + direction));
    const target = turns[targetIndex];
    if (target !== undefined) {
      jumpToTurn(sessionId, target);
    }
  }

  let hoveredIndex = -1;
  let pointerInRail = false;
  let lastSessionId: string | undefined;

  function resetTransientState(): void {
    hoveredIndex = -1;
    pointerInRail = false;
  }

  // Desktop v2.6.0 exposes no settings-open query. On a root session the composer stays
  // Active() while Delivery() turns null once Settings covers the timeline; both reads
  // register the host dependency that changes with Settings, so the overlay re-renders.
  function settingsOpen(): boolean {
    return Composer.Active() && Composer.Delivery() == null;
  }

  // Leaving a row keeps the last hovered index so the wave stays stable across row gaps;
  // leaving the whole rail clears it in handleRailHoverChange.
  function handleHoverChange(index: number): void {
    let dirty = false;
    if (!pointerInRail) {
      pointerInRail = true;
      dirty = true;
    }
    if (hoveredIndex !== index) {
      hoveredIndex = index;
      dirty = true;
    }
    if (dirty) {
      changed.Fire();
    }
  }

  function handleRailHoverChange(entered: boolean): void {
    let dirty = false;
    if (pointerInRail !== entered) {
      pointerInRail = entered;
      dirty = true;
    }
    if (!entered && hoveredIndex !== -1) {
      hoveredIndex = -1;
      dirty = true;
    }
    if (dirty) {
      changed.Fire();
    }
  }

  ctx.AddSlot({
    id: "navigation-rail",
    at: "window.overlay",
    order: 50,
    render(view, props) {
      const sessionId = props.sessionId;
      if (sessionId == null || sessionId === "" || Layout.Narrow() || settingsOpen() || Dialog.AnyOpen()) {
        resetTransientState();
        lastSessionId = sessionId ?? undefined;
        return null;
      }

      if (sessionId !== lastSessionId) {
        resetTransientState();
        lastSessionId = sessionId;
      }

      const locale = I18n.Locale().id;
      const currentHistory = ensureHistory(sessionId, locale);
      if (currentHistory.status === "loading") {
        resetTransientState();
        return null;
      }

      const { turns, indexByMessage } = readTurns(sessionId);
      if (turns.length < MIN_TURNS) {
        resetTransientState();
        return null;
      }

      const activeMessage = Timeline.ActiveMessage();
      const activeIndex = activeMessage ? (indexByMessage.get(activeMessage) ?? -1) : -1;

      if (hoveredIndex >= turns.length) {
        hoveredIndex = -1;
      }

      const paneInsetRight = Layout.RegionOpen(sessionId)
        ? Layout.SideWidth() + SIDE_PANEL_INSET_RIGHT
        : BASE_PANE_INSET_RIGHT;
      const pinRight = paneInsetRight + RAIL_OFFSET_X;
      const themeId = Theme.Current().id;

      const memoVersion = [
        sessionId,
        turnsVersion,
        activeIndex,
        hoveredIndex,
        pointerInRail ? 1 : 0,
        pinRight,
        I18n.Locale().id,
        themeId,
        view.dark ? 1 : 0,
      ].join("|");

      return view.Memo("navigation-rail-overlay", memoVersion, () =>
        renderNavigationRail(view, {
          sessionId,
          turns,
          turnsVersion,
          themeId,
          activeIndex,
          hoveredIndex,
          pointerInRail,
          pinRight,
          i18n: I18n,
          onHoverChange: handleHoverChange,
          onRailHoverChange: handleRailHoverChange,
          onJump(turn) {
            jumpToTurn(sessionId, turn);
          },
          onStepTurn(direction) {
            stepTurn(sessionId, direction);
          },
        }),
      );
    },
  });

  ctx.Disposing.Connect(() => {
    timelineConn.Disconnect();
    routedConn.Disconnect();
    historyTask?.cancel();
  });
});
