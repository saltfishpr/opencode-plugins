import { renderNavigationRail } from "./rail";
import {
  buildSettingsEntries,
  clampOffsetX,
  DEFAULT_OFFSET_X,
  DEFAULT_SETTINGS,
  normalizeSettings,
  renderSettingsPage,
  type RailSettings,
} from "./settings";
import { buildRailTurns, type RailTurn, type RailTurns } from "./turns";

const plugin = require("@opencode/plugin");

const DOUBLE_TAP_MS = 350;
const TAP_SLOP_PT = 2;
// Mirror the chat panel's trailing inset from the window edge: 8 pt page inset when
// the side panel is closed, or side panel width + 8 pt row gap + 8 pt page inset.
const BASE_PANE_INSET_RIGHT = 8;
const SIDE_PANEL_INSET_RIGHT = 16;

export default plugin.defineWindow((ctx) => {
  const Timeline = ctx.GetService("Timeline");
  const Store = ctx.GetService("Store");
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Sessions = ctx.GetService("Sessions");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const Toast = ctx.GetService("Toast");

  const offsetStore = Store.Value<number>("offset-x", DEFAULT_OFFSET_X);
  const settingsStore = Store.Value<RailSettings>("settings", DEFAULT_SETTINGS);
  const collapsedStore = Store.Memory<boolean>("collapsed", false);
  const changed = ctx.CreateSignal<[]>();
  let cachedTurns: (RailTurns & { sessionId: string; locale: string }) | undefined;
  let turnsVersion = 0;

  Timeline.Changed.Connect(() => {
    if (!cachedTurns) return;
    cachedTurns = undefined;
    changed.Fire();
  });

  function readTurns(sessionId: string): RailTurns {
    const locale = I18n.Locale().id;
    if (cachedTurns?.sessionId !== sessionId || cachedTurns.locale !== locale) {
      cachedTurns = { sessionId, locale, ...buildRailTurns(Timeline.Turns(sessionId), I18n.T("turn.emptyPrompt")) };
      turnsVersion++;
    }
    return cachedTurns;
  }

  function currentSettings(): RailSettings {
    return normalizeSettings(settingsStore.Get());
  }

  function updateSettings(patch: Partial<RailSettings>): void {
    const next = normalizeSettings({ ...currentSettings(), ...patch });
    settingsStore.Set(next);
  }

  function jumpToTurn(sessionId: string, turn: RailTurn): void {
    Timeline.ScrollToMessage(sessionId, turn.messageId, { highlight: true });
  }

  function stepTurn(sessionId: string, direction: -1 | 1): void {
    const { turns, indexByMessage } = readTurns(sessionId);
    if (turns.length === 0) return;
    const currentIndex = indexByMessage.get(Timeline.ActiveMessage() ?? "") ?? -1;

    let targetIndex: number;
    if (currentIndex < 0) {
      targetIndex = direction < 0 ? turns.length - 1 : 0;
    } else {
      targetIndex = Math.max(0, Math.min(turns.length - 1, currentIndex + direction));
    }

    const target = turns[targetIndex];
    if (target !== undefined) {
      jumpToTurn(sessionId, target);
    }
  }

  let gesture: { startX: number; dragX?: number } | undefined;
  let lastHandleTapAt = 0;
  let hoveredIndex = -1;
  let pointerInRail = false;
  let lastSessionId: string | undefined;

  function resetTransientState(): void {
    gesture = undefined;
    lastHandleTapAt = 0;
    hoveredIndex = -1;
    pointerInRail = false;
  }

  function resetOffset(): void {
    gesture = undefined;
    lastHandleTapAt = 0;
    offsetStore.Set(DEFAULT_OFFSET_X);
    changed.Fire();
    Toast.Info(I18n.T("toast.positionReset", { x: DEFAULT_OFFSET_X }));
  }

  function handleDrag(ev: UiEvent): void {
    if (ev.phase === "down") {
      gesture = { startX: clampOffsetX(offsetStore.Get()) };
      return;
    }
    if (!gesture) return;
    const dx = ev.dx ?? 0;
    const withinTap = Math.abs(dx) <= TAP_SLOP_PT && Math.abs(ev.dy ?? 0) <= TAP_SLOP_PT;
    const nextX = clampOffsetX(gesture.startX - dx);
    if (ev.phase === "move") {
      if ((gesture.dragX === undefined && withinTap) || gesture.dragX === nextX) return;
      gesture.dragX = nextX;
      hoveredIndex = -1;
      changed.Fire();
      return;
    }
    if (ev.phase !== "up") return;

    const dragged = gesture.dragX !== undefined;
    gesture = undefined;
    if (ev.cancelled) {
      lastHandleTapAt = 0;
      if (dragged) changed.Fire();
      return;
    }
    if (!dragged && withinTap) {
      const now = Date.now();
      if (now - lastHandleTapAt <= DOUBLE_TAP_MS) resetOffset();
      else lastHandleTapAt = now;
      return;
    }
    lastHandleTapAt = 0;
    offsetStore.Set(nextX);
    changed.Fire();
  }

  function handleHoverChange(index: number, entered: boolean): void {
    let dirty = false;
    if (entered) {
      if (!pointerInRail) {
        pointerInRail = true;
        dirty = true;
      }
      if (hoveredIndex !== index) {
        hoveredIndex = index;
        dirty = true;
      }
    } else if (hoveredIndex === index) {
      hoveredIndex = -1;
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

  function handleToggleCollapse(): void {
    hoveredIndex = -1;
    pointerInRail = false;
    collapsedStore.Set(!(collapsedStore.Get() === true));
  }

  ctx.AddSlot({
    id: "navigation-rail",
    at: "window.overlay",
    order: 50,
    render(view, props) {
      const settings = currentSettings();
      const sessionId = props.sessionId;
      if (!settings.enabled || sessionId == null || sessionId === "" || Layout.Narrow() || Dialog.AnyOpen()) {
        resetTransientState();
        lastSessionId = sessionId ?? undefined;
        return null;
      }

      if (sessionId !== lastSessionId) {
        resetTransientState();
        lastSessionId = sessionId;
      }

      const { turns, indexByMessage } = readTurns(sessionId);
      if (turns.length < settings.minTurns) {
        resetTransientState();
        return null;
      }

      const activeIndex = indexByMessage.get(Timeline.ActiveMessage() ?? "") ?? -1;
      const collapsed = collapsedStore.Get() === true;
      if (hoveredIndex >= turns.length) {
        hoveredIndex = -1;
      }

      const liveOffset = gesture?.dragX ?? clampOffsetX(offsetStore.Get());
      const paneInsetRight = Layout.RegionOpen(sessionId)
        ? Layout.SideWidth() + SIDE_PANEL_INSET_RIGHT
        : BASE_PANE_INSET_RIGHT;
      const pinRight = paneInsetRight + liveOffset;
      const dragging = gesture?.dragX !== undefined;
      const themeId = Theme.Current().id;

      const memoVersion = [
        sessionId,
        turnsVersion,
        activeIndex,
        hoveredIndex,
        pointerInRail ? 1 : 0,
        liveOffset,
        pinRight,
        dragging ? 1 : 0,
        collapsed ? 1 : 0,
        I18n.Locale().id,
        themeId,
        view.dark ? 1 : 0,
        settingsStore.Version(),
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
          liveOffset,
          pinRight,
          dragging,
          collapsed,
          settings,
          i18n: I18n,
          onDrag: handleDrag,
          onHoverChange: handleHoverChange,
          onRailHoverChange: handleRailHoverChange,
          onJump(turn) {
            jumpToTurn(sessionId, turn);
          },
          onStepTurn(direction) {
            stepTurn(sessionId, direction);
          },
          onToggleCollapse: handleToggleCollapse,
        }),
      );
    },
  });

  let disposed = false;

  function registerLocalizedContributions(): void {
    ctx.AddCommand({
      id: "toggle",
      title: I18n.T("command.toggle.title"),
      description: I18n.T("command.toggle.description"),
      group: I18n.T("command.group"),
      section: "navigation",
      keywords: "navigation rail turns toggle show hide",
      bind: "alt+shift+n",
      run() {
        const settings = currentSettings();
        if (!settings.enabled) {
          collapsedStore.Set(false);
          updateSettings({ enabled: true });
        } else {
          updateSettings({ enabled: false });
        }
      },
    });
    ctx.AddCommand({
      id: "reset-position",
      title: I18n.T("command.resetPosition.title"),
      description: I18n.T("command.resetPosition.description", { x: DEFAULT_OFFSET_X }),
      group: I18n.T("command.group"),
      section: "navigation",
      keywords: "navigation rail offset position reset drag right",
      run: resetOffset,
    });
    ctx.AddCommand({
      id: "previous-turn",
      title: I18n.T("command.previousTurn.title"),
      description: I18n.T("command.previousTurn.description"),
      group: I18n.T("command.group"),
      section: "navigation",
      keywords: "navigation rail previous turn prompt up",
      requiresSession: true,
      run() {
        const routed = Sessions.Routed();
        if (routed != null) {
          stepTurn(routed.id, -1);
        }
      },
    });
    ctx.AddCommand({
      id: "next-turn",
      title: I18n.T("command.nextTurn.title"),
      description: I18n.T("command.nextTurn.description"),
      group: I18n.T("command.group"),
      section: "navigation",
      keywords: "navigation rail next turn prompt down",
      requiresSession: true,
      run() {
        const routed = Sessions.Routed();
        if (routed != null) {
          stepTurn(routed.id, 1);
        }
      },
    });
    ctx.AddSettingsPage({
      id: "navigation-rail",
      icon: "navigation-rail",
      title: I18n.T("settings.title"),
      description: I18n.T("settings.description"),
      entries: buildSettingsEntries(I18n),
      render(view) {
        return renderSettingsPage(view, I18n, {
          settings: currentSettings(),
          offsetX: clampOffsetX(offsetStore.Get()),
          updateSettings,
          resetOffset,
        });
      },
    });
  }

  registerLocalizedContributions();

  I18n.Changed.Connect(() => {
    if (disposed) return;
    registerLocalizedContributions();
  });

  ctx.Disposing.Connect(() => {
    disposed = true;
  });
});
