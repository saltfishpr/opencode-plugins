import { renderNavigationRail } from "./rail";
import { buildRailTurns, type RailTurn, type RailTurns } from "./turns";

const plugin = require("@opencode/plugin");

// Mirror the chat panel's trailing inset from the window edge: 8 pt page inset when
// the side panel is closed, or side panel width + 8 pt row gap + 8 pt page inset.
const BASE_PANE_INSET_RIGHT = 8;
const SIDE_PANEL_INSET_RIGHT = 16;
const RAIL_OFFSET_X = 16;
const MIN_TURNS = 7;

export default plugin.defineWindow((ctx) => {
  const Timeline = ctx.GetService("Timeline");
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Sessions = ctx.GetService("Sessions");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal<[]>();
  let cachedTurns: (RailTurns & { sessionId: string; locale: string }) | undefined;
  let turnsVersion = 0;

  function invalidateTurns(): void {
    if (cachedTurns === undefined) return;
    cachedTurns = undefined;
    changed.Fire();
  }

  const timelineConn = Timeline.Changed.Connect(invalidateTurns);
  const routedConn = Sessions.RoutedChanged.Connect(invalidateTurns);

  function readTurns(sessionId: string): RailTurns {
    const locale = I18n.Locale().id;
    if (cachedTurns?.sessionId !== sessionId || cachedTurns.locale !== locale) {
      cachedTurns = { sessionId, locale, ...buildRailTurns(Timeline.Turns(sessionId), I18n.T("turn.emptyPrompt")) };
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
      if (sessionId == null || sessionId === "" || Layout.Narrow() || Dialog.AnyOpen()) {
        resetTransientState();
        lastSessionId = sessionId ?? undefined;
        return null;
      }

      if (sessionId !== lastSessionId) {
        resetTransientState();
        lastSessionId = sessionId;
      }

      const { turns, indexByMessage } = readTurns(sessionId);
      if (turns.length < MIN_TURNS) {
        resetTransientState();
        return null;
      }

      const activeMessage = Timeline.ActiveMessage();
      const activeIndex = activeMessage ? (indexByMessage.get(activeMessage) ?? -1) : -1;
      const activeTurn = activeIndex >= 0 ? turns[activeIndex] : undefined;
      // ActiveMessage is the top visible row. When it is an assistant reply, that turn's
      // user prompt has scrolled above the viewport, so visible user turns start at the next turn,
      // except for the last turn where its reply keeps the turn highlighted.
      const visibleFrom =
        activeIndex < 0
          ? -1
          : activeTurn?.messageId === activeMessage
            ? activeIndex
            : Math.min(turns.length - 1, activeIndex + 1);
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
        visibleFrom,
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
          visibleFrom,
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
  });
});
