import type { RailSettings } from "./settings";
import type { RailTurn } from "./turns";

const ui = require("@opencode/ui");

const OVERLAY_TOP_INSET = 64;
const OVERLAY_BOTTOM_INSET = 80;
const RAIL_MAX_HEIGHT = 520;
// Card vertical chrome: py (4*2) + borderWidth (1*2) + handle (14) + divider (1) + small iconButton (24) + 3 gaps (2*3).
const RAIL_CHROME_HEIGHT = 55;
const RAIL_MAX_LIST_HEIGHT = RAIL_MAX_HEIGHT - RAIL_CHROME_HEIGHT;
const RAIL_WIDTH_TICKS = 34;
const RAIL_WIDTH_COMPACT = 42;
const TICK_ROW_HEIGHT = 12;
const TICK_ROW_GAP = 1;
const COMPACT_ROW_HEIGHT = 22;
const COMPACT_ROW_GAP = 2;

const RAIL_CARD_BASE: UiFrameProps = Object.freeze({
  direction: "col",
  minH: 0,
  maxH: RAIL_MAX_HEIGHT,
  shrink: true,
  fill: "surface-1",
  borderWidth: 1,
  radius: 10,
  shadow: "raised",
  px: 3,
  py: 4,
  gap: 2,
  focusable: true,
  role: "region",
});

const COLLAPSED_CARD_BASE: UiFrameProps = Object.freeze({
  direction: "col",
  w: 30,
  fill: "surface-1",
  borderWidth: 1,
  radius: 10,
  shadow: "raised",
  px: 2,
  py: 3,
  gap: 2,
  align: "center",
});

const DRAG_HANDLE_BASE: UiBoxProps = Object.freeze({
  w: "full",
  h: 14,
  center: true,
  radius: 4,
  hover: "surface-hover",
  helpSide: "left",
});

const TICK_ROW_BASE: UiBoxProps = Object.freeze({
  w: "full",
  h: TICK_ROW_HEIGHT,
  px: 3,
  align: "center",
  justify: "start",
  radius: 4,
  cursor: "pointer",
  role: "button",
});

const COMPACT_ROW_BASE: UiBoxProps = Object.freeze({
  w: "full",
  h: COMPACT_ROW_HEIGHT,
  px: 4,
  center: true,
  radius: 6,
  hover: "surface-hover",
  cursor: "pointer",
  role: "button",
});

const PREVIEW_BOX: UiBoxProps = Object.freeze({
  w: 280,
  maxW: 320,
  gap: 6,
  py: 2,
});

const PREVIEW_HEADER: UiBoxProps = Object.freeze({
  w: "full",
  justify: "between",
  align: "center",
  gap: 8,
});

const PREVIEW_PROMPT: UiTextProps = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 18,
  color: "text-strong",
  wrap: true,
  maxLines: 3,
});

const PREVIEW_REPLY_META: UiTextProps = Object.freeze({
  size: 11,
  weight: "medium",
  color: "text-faint",
  noWrap: true,
});

const PREVIEW_REPLY_TEXT: UiTextProps = Object.freeze({
  size: 12,
  lineHeight: 17,
  color: "text-muted",
  wrap: true,
  maxLines: 3,
});

const PREVIEW_TIME: UiTextProps = Object.freeze({
  size: 11,
  color: "text-faint",
  tabular: true,
  noWrap: true,
});

const COMPACT_NUM_BASE: UiTextProps = Object.freeze({
  size: 11,
  tabular: true,
  noWrap: true,
});

export interface RailRenderOptions {
  readonly sessionId: string;
  readonly turns: readonly RailTurn[];
  readonly turnsVersion: number;
  readonly themeId: string;
  readonly activeIndex: number;
  readonly hoveredIndex: number;
  readonly pointerInRail: boolean;
  readonly liveOffset: number;
  readonly pinRight: number;
  readonly dragging: boolean;
  readonly collapsed: boolean;
  readonly settings: RailSettings;
  readonly i18n: I18nService;
  readonly onDrag: UiHandler;
  readonly onHoverChange: (index: number, entered: boolean) => void;
  readonly onRailHoverChange: (entered: boolean) => void;
  readonly onJump: (turn: RailTurn) => void;
  readonly onStepTurn: (direction: -1 | 1) => void;
  readonly onToggleCollapse: () => void;
}

function isSameLocalDay(timestamp: number): boolean {
  const then = new Date(timestamp);
  const now = new Date();
  return (
    then.getFullYear() === now.getFullYear() && then.getMonth() === now.getMonth() && then.getDate() === now.getDate()
  );
}

function formatTurnTime(i18n: I18nService, timestamp: number): string | undefined {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  return i18n.Date(timestamp, isSameLocalDay(timestamp) ? "time" : "monthDayTime");
}

function renderDragHandle(
  view: View,
  i18n: I18nService,
  liveOffset: number,
  dragging: boolean,
  onDrag: UiHandler,
): UiNode {
  const dotColor: SemanticToken = dragging ? "accent" : "icon-weak";
  return ui.row(
    DRAG_HANDLE_BASE,
    {
      key: "rail-drag-handle",
      cursor: dragging ? "grabbing" : "grab",
      label: i18n.T("dragHandle.label"),
      help: i18n.T("dragHandle.help", { x: liveOffset }),
      onDrag: view.Handler(onDrag),
    },
    [ui.icon("outline-dots", { size: 12, color: dotColor })],
  );
}

function renderPreviewContent(turn: RailTurn, isActive: boolean, showReplies: boolean, i18n: I18nService): UiNode {
  const formattedTime = formatTurnTime(i18n, turn.timestamp);

  const headerLeft: UiNode[] = [
    ui.text(`#${turn.index}`, {
      size: 11,
      weight: "semibold",
      tabular: true,
      color: isActive ? "accent" : "text-muted",
      noWrap: true,
    }),
  ];
  if (isActive) {
    headerLeft.push(ui.badge({ text: i18n.T("turn.current") }));
  }

  const children: UiNode[] = [
    ui.row(PREVIEW_HEADER, [
      ui.row({ gap: 6, align: "center" }, headerLeft),
      formattedTime !== undefined ? ui.text(formattedTime, PREVIEW_TIME) : null,
    ]),
    ui.text(turn.prompt, PREVIEW_PROMPT),
  ];

  if (showReplies && turn.reply !== undefined && turn.reply !== "") {
    const metaParts: string[] = [i18n.T("turn.reply")];
    if (!turn.completed) {
      metaParts.push(i18n.T("turn.inProgress"));
    } else if (turn.steps > 1) {
      metaParts.push(i18n.T("turn.steps", { count: turn.steps }));
    }

    children.push(
      ui.divider({ opacity: 0.6 }),
      ui.col({ w: "full", gap: 3 }, [
        ui.text(metaParts.join(" · "), PREVIEW_REPLY_META),
        ui.text(turn.reply, PREVIEW_REPLY_TEXT),
      ]),
    );
  }

  return ui.col(PREVIEW_BOX, children);
}

function tickBarAppearance(
  index: number,
  hoveredIndex: number,
  isActive: boolean,
): { w: number; h: number; fill: SemanticToken; opacity: number } {
  const hasHover = hoveredIndex >= 0;
  const distance = hasHover ? Math.abs(index - hoveredIndex) : 4;
  const isHovered = hasHover && distance === 0;

  let width = isActive ? 18 : 10;
  if (hasHover) {
    if (distance === 0) width = 22;
    else if (distance === 1) width = 18;
    else if (distance === 2) width = 14;
    else width = isActive ? 14 : 10;
  }

  const height = isActive || isHovered ? 3 : 2;
  const fill: SemanticToken = isActive
    ? "accent"
    : isHovered
      ? "text-strong"
      : distance === 1
        ? "text-base"
        : "text-faint";
  const opacity = isActive || isHovered ? 1 : distance === 1 ? 0.75 : distance === 2 ? 0.55 : 0.4;

  return { w: width, h: height, fill, opacity };
}

function buildRowVersions(count: number, activeIndex: number, hoveredIndex: number, isCompact: boolean): number[] {
  const versions = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const isActive = i === activeIndex ? 1 : 0;
    if (isCompact) {
      versions[i] = isActive | (hoveredIndex === i ? 2 : 0);
    } else {
      const hoverBucket = hoveredIndex < 0 ? (isActive ? 4 : 3) : Math.min(3, Math.abs(i - hoveredIndex));
      versions[i] = isActive * 8 + hoverBucket;
    }
  }
  return versions;
}

function renderTurnItem(
  view: View,
  turn: RailTurn,
  index: number,
  previewBaseVersion: string,
  options: RailRenderOptions,
): UiNode {
  const { activeIndex, hoveredIndex, dragging, settings, i18n, onHoverChange, onJump } = options;
  const isActive = activeIndex === index;
  const isHovered = hoveredIndex === index;

  const onHover = view.Handler((ev) => {
    onHoverChange(index, ev.entered === true);
  });

  const onPress = view.Handler(() => {
    onJump(turn);
  });

  let trigger: UiNode;
  if (settings.displayMode === "compact") {
    trigger = ui.row(
      COMPACT_ROW_BASE,
      {
        key: `turn-${turn.id}`,
        fill: isActive ? "accent-subtle" : undefined,
        label: `#${turn.index} ${turn.prompt}`,
        onHover,
        onPress,
      },
      [
        ui.text(String(turn.index), COMPACT_NUM_BASE, {
          weight: isActive ? "semibold" : "medium",
          color: isActive ? "accent" : isHovered ? "text-strong" : "text-muted",
        }),
      ],
    );
  } else {
    const bar = tickBarAppearance(index, hoveredIndex, isActive);
    trigger = ui.row(
      TICK_ROW_BASE,
      {
        key: `turn-${turn.id}`,
        label: `#${turn.index} ${turn.prompt}`,
        onHover,
        onPress,
      },
      [
        ui.box({
          w: bar.w,
          h: bar.h,
          radius: 2,
          fill: bar.fill,
          opacity: bar.opacity,
        }),
      ],
    );
  }

  // Memoize preview content independently of `hoveredIndex` so hover wave updates never re-format tooltip cards.
  const previewVersion = `${previewBaseVersion}|${turn.index}|${isActive ? 1 : 0}|${turn.timestamp}|${turn.completed ? 1 : 0}|${turn.steps}|${turn.prompt.length}:${turn.prompt}|${turn.reply ?? ""}`;
  const preview = dragging
    ? ui.box({})
    : view.Memo(`turn-preview-${turn.id}`, previewVersion, () =>
        renderPreviewContent(turn, isActive, settings.showReplies, i18n),
      );

  return ui.tooltip(
    {
      key: `turn-tip-${turn.id}`,
      w: "full",
      side: "left",
      align: "center",
      gap: 10,
      disabled: dragging,
    },
    [trigger, preview],
  );
}

/**
 * Renders the floating rail in `window.overlay`.
 * The outer column intentionally has no fill or event handlers so clicks
 * anywhere outside the floating card pass through to the host timeline.
 */
export function renderNavigationRail(view: View, options: RailRenderOptions): UiNode {
  const {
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
    i18n,
    onDrag,
    onRailHoverChange,
    onJump,
    onStepTurn,
    onToggleCollapse,
  } = options;

  const border: SemanticToken = dragging ? "border-focus" : "border-weak";
  const handle = renderDragHandle(view, i18n, liveOffset, dragging, onDrag);

  let card: UiNode;
  if (collapsed) {
    const expandLabel = i18n.T("rail.expand", { count: turns.length });
    card = ui.frame(
      COLLAPSED_CARD_BASE,
      {
        key: "nav-rail-collapsed",
        border,
        label: i18n.T("rail.label"),
      },
      [
        handle,
        ui.iconButton({
          key: "rail-expand-btn",
          focusReturn: "rail-collapse-btn",
          icon: "navigation-rail",
          variant: "ghost",
          size: "small",
          label: expandLabel,
          help: expandLabel,
          helpSide: "left",
          onPress: view.Handler(() => {
            onToggleCollapse();
          }),
        }),
      ],
    );
  } else {
    const previewBaseVersion = `${settings.showReplies ? 1 : 0}|${i18n.Locale().id}|${themeId}|${view.dark ? 1 : 0}`;
    const listBaseVersion = `${sessionId}|${turnsVersion}|${dragging ? 1 : 0}|${settings.displayMode}|${previewBaseVersion}`;
    const turnsListVersion = `${listBaseVersion}|${activeIndex}|${hoveredIndex}|${pointerInRail ? 1 : 0}`;

    const isCompact = settings.displayMode === "compact";
    const rowHeight = isCompact ? COMPACT_ROW_HEIGHT : TICK_ROW_HEIGHT;
    const rowGap = isCompact ? COMPACT_ROW_GAP : TICK_ROW_GAP;
    const contentHeight = turns.length > 0 ? turns.length * rowHeight + (turns.length - 1) * rowGap : 0;
    const listHeight = Math.min(contentHeight, RAIL_MAX_LIST_HEIGHT);
    const scrollToIndex = !pointerInRail && activeIndex >= 0 ? activeIndex : undefined;

    // Wrap `ui.virtualList` in a container so `view.Memo` does not overwrite the list's key
    // (preserving per-session / per-mode `scrollToIndex` tracking in the host).
    const turnsList = view.Memo("rail-turns-scroll", turnsListVersion, () =>
      ui.col({ w: "full", minH: 0, shrink: true }, [
        ui.virtualList({
          key: `rail-turns-vlist-${sessionId}-${settings.displayMode}`,
          w: "full",
          h: listHeight,
          minH: 0,
          shrink: true,
          count: turns.length,
          estimatedRowHeight: rowHeight,
          gap: rowGap,
          version: listBaseVersion,
          rowVersions: buildRowVersions(turns.length, activeIndex, hoveredIndex, isCompact),
          rowKey: (index) => turns[index]?.id ?? String(index),
          renderRow: (index) => {
            const turn = turns[index];
            if (turn === undefined) return ui.box({ w: "full", h: rowHeight });
            return renderTurnItem(view, turn, index, previewBaseVersion, options);
          },
          scrollToIndex,
        }),
      ]),
    );
    const collapseLabel = i18n.T("rail.collapse");

    card = ui.frame(
      RAIL_CARD_BASE,
      {
        key: "nav-rail-card",
        w: isCompact ? RAIL_WIDTH_COMPACT : RAIL_WIDTH_TICKS,
        border,
        label: i18n.T("rail.label"),
        keys: ["ArrowUp", "ArrowDown", "Home", "End"],
        onKey: view.Handler((ev) => {
          if (ev.keyName === "ArrowUp") {
            onStepTurn(-1);
          } else if (ev.keyName === "ArrowDown") {
            onStepTurn(1);
          } else if (ev.keyName === "Home") {
            const first = turns[0];
            if (first !== undefined) onJump(first);
          } else if (ev.keyName === "End") {
            const last = turns[turns.length - 1];
            if (last !== undefined) onJump(last);
          }
        }),
        onHover: view.Handler((ev) => {
          onRailHoverChange(ev.entered === true);
        }),
      },
      [
        handle,
        turnsList,
        ui.divider({ opacity: 0.5 }),
        ui.iconButton({
          key: "rail-collapse-btn",
          icon: "chevron-up",
          variant: "ghost-muted",
          size: "small",
          w: "full",
          label: collapseLabel,
          help: collapseLabel,
          helpSide: "left",
          focusReturn: "rail-expand-btn",
          onPress: view.Handler(onToggleCollapse),
        }),
      ],
    );
  }

  return ui.col(
    {
      key: "nav-rail-overlay",
      pin: {
        right: pinRight,
        top: OVERLAY_TOP_INSET,
        bottom: OVERLAY_BOTTOM_INSET,
      },
      justify: settings.verticalAlign,
    },
    [card],
  );
}
