import { renderNavigationRail, type RailLabels, type RailNavAction } from "./rail";
import { createTurnStore } from "./turn-store";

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
  const Composer = ctx.GetService("Composer");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal<[]>();
  const store = createTurnStore(ctx, () => changed.Fire());

  let hoveredIndex = -1;
  let pointerInRail = false;
  let lastSessionKey: string | undefined;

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
    if (dirty) changed.Fire();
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
    if (dirty) changed.Fire();
  }

  function handleNavigate(sessionId: string, action: RailNavAction): void {
    if (action.kind === "jump") {
      Timeline.ScrollToMessage(sessionId, action.turn.messageId);
      return;
    }
    const data = store.current(sessionId);
    if (data === undefined || data.turns.length === 0) return;

    const { turns, indexByMessage } = data;
    let targetIndex: number;
    if (action.kind === "edge") {
      targetIndex = action.to === "first" ? 0 : turns.length - 1;
    } else {
      const activeMessage = Timeline.ActiveMessage();
      const currentIndex = activeMessage ? (indexByMessage.get(activeMessage) ?? -1) : -1;
      targetIndex =
        currentIndex < 0
          ? action.direction < 0
            ? turns.length - 1
            : 0
          : Math.max(0, Math.min(turns.length - 1, currentIndex + action.direction));
    }

    const target = turns[targetIndex];
    if (target !== undefined) {
      Timeline.ScrollToMessage(sessionId, target.messageId);
    }
  }

  ctx.AddSlot({
    id: "navigation-rail",
    at: "window.overlay",
    order: 50,
    render(view, props) {
      const sessionId = props.sessionId;
      const server = props.server || undefined;
      const sessionKey = `${server ?? ""}\0${sessionId ?? ""}`;

      if (sessionId == null || sessionId === "") {
        store.leave();
        resetTransientState();
        lastSessionKey = undefined;
        return null;
      }

      if (Layout.Narrow() || settingsOpen() || Dialog.AnyOpen()) {
        resetTransientState();
        lastSessionKey = sessionKey;
        return null;
      }

      if (sessionKey !== lastSessionKey) {
        resetTransientState();
        lastSessionKey = sessionKey;
      }

      const snapshot = store.sync(sessionId, server);
      if (snapshot.status === "loading") {
        resetTransientState();
        return null;
      }

      const { turns: railTurns, version } = snapshot;
      if (railTurns.turns.length < MIN_TURNS) {
        resetTransientState();
        return null;
      }

      const activeMessage = Timeline.ActiveMessage();
      const activeIndex = activeMessage ? (railTurns.indexByMessage.get(activeMessage) ?? -1) : -1;
      const effectiveHoveredIndex = pointerInRail && hoveredIndex < railTurns.turns.length ? hoveredIndex : -1;

      const localeId = I18n.Locale().id;
      const labels: RailLabels = {
        rail: I18n.T("rail.label"),
        emptyPrompt: I18n.T("turn.emptyPrompt"),
      };
      const paneInsetRight = Layout.RegionOpen(sessionId)
        ? Layout.SideWidth() + SIDE_PANEL_INSET_RIGHT
        : BASE_PANE_INSET_RIGHT;
      const pinRight = paneInsetRight + RAIL_OFFSET_X;
      const themeId = Theme.Current().id;
      const darkFlag = view.dark ? 1 : 0;

      const previewBaseVersion = `${themeId}|${darkFlag}`;
      const listBaseVersion = `${sessionKey}|${version}|${localeId}|${previewBaseVersion}`;
      const listVersion = `${listBaseVersion}|${activeIndex}|${effectiveHoveredIndex}|${pointerInRail ? 1 : 0}`;
      const memoVersion = `${listVersion}|${pinRight}`;

      return view.Memo("navigation-rail-overlay", memoVersion, () =>
        renderNavigationRail(view, {
          sessionKey,
          turns: railTurns.turns,
          listVersion,
          listBaseVersion,
          previewVersion: previewBaseVersion,
          activeIndex,
          hoveredIndex: effectiveHoveredIndex,
          pointerInRail,
          pinRight,
          labels,
          onHoverChange: handleHoverChange,
          onRailHoverChange: handleRailHoverChange,
          onNavigate: (action) => handleNavigate(sessionId, action),
        }),
      );
    },
  });

  ctx.Disposing.Connect(() => {
    store.dispose();
  });
});
