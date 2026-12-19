import type { RailTurn } from "./turns";

const ui = require("@opencode/ui");

const OVERLAY_TOP_INSET = 64;
const OVERLAY_BOTTOM_INSET = 80;
const RAIL_MAX_HEIGHT = 520;
const RAIL_PADDING_X = 3;
const RAIL_PADDING_Y = 4;
const RAIL_MAX_LIST_HEIGHT = RAIL_MAX_HEIGHT - RAIL_PADDING_Y * 2;
const RAIL_TICK_WIDTH = 40;
const RAIL_WIDTH = RAIL_TICK_WIDTH + RAIL_PADDING_X * 2;
const TICK_BAR_HEIGHT = 2;
const TICK_BAR_MIN_WIDTH = 12;
const TICK_WAVE_STEP = 8;
const TICK_WAVE_MAX_DISTANCE = 4;
const TICK_OPACITY_EMPHASIZED = 0.9;
const TICK_OPACITY_DIM = 0.29;
const TICK_ROW_HEIGHT = 12;
const TICK_ROW_GAP = 1;

const RAIL_CONTAINER_BASE: UiFrameProps = Object.freeze({
  direction: "col",
  minH: 0,
  maxH: RAIL_MAX_HEIGHT,
  shrink: true,
  px: RAIL_PADDING_X,
  py: RAIL_PADDING_Y,
  focusable: true,
  role: "region",
});

const TICK_ROW_BASE: UiBoxProps = Object.freeze({
  w: RAIL_TICK_WIDTH,
  h: TICK_ROW_HEIGHT,
  align: "center",
  cursor: "pointer",
  role: "button",
});

const PREVIEW_BOX: UiBoxProps = Object.freeze({
  w: 280,
  gap: 6,
  py: 2,
});

const PREVIEW_PROMPT: UiTextProps = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 18,
  color: "text-strong",
  wrap: true,
  maxLines: 3,
});

const PREVIEW_REPLY_TEXT: UiTextProps = Object.freeze({
  size: 12,
  lineHeight: 17,
  color: "text-muted",
  wrap: true,
  maxLines: 3,
});

export interface RailRenderOptions {
  readonly sessionId: string;
  readonly turns: readonly RailTurn[];
  readonly turnsVersion: number;
  readonly themeId: string;
  readonly activeIndex: number;
  readonly visibleFrom: number;
  readonly visibleTo: number;
  readonly hoveredIndex: number;
  readonly pointerInRail: boolean;
  readonly pinRight: number;
  readonly i18n: I18nService;
  readonly onHoverChange: (index: number) => void;
  readonly onRailHoverChange: (entered: boolean) => void;
  readonly onJump: (turn: RailTurn) => void;
  readonly onStepTurn: (direction: -1 | 1) => void;
}

// The host wraps text at whitespace and CJK boundaries but lets long Latin tokens run past the
// 280px preview card, so insert zero-width break opportunities inside long unbroken runs.
const PREVIEW_BREAK_CHUNK = /\S{16}/gu;

function addSoftBreaks(text: string): string {
  return text.replace(PREVIEW_BREAK_CHUNK, "$&\u200B");
}

function renderPreviewContent(turn: RailTurn): UiNode {
  const children: UiNode[] = [ui.text(addSoftBreaks(turn.prompt), PREVIEW_PROMPT)];

  if (turn.reply !== undefined && turn.reply !== "") {
    children.push(ui.text(addSoftBreaks(turn.reply), PREVIEW_REPLY_TEXT));
  }

  return ui.col(PREVIEW_BOX, children);
}

interface TickState {
  readonly width: number;
  readonly opacity: number;
  readonly version: number;
}

function tickState(index: number, visibleFrom: number, visibleTo: number, hoveredIndex: number): TickState {
  const isVisible = visibleFrom >= 0 && index >= visibleFrom && index <= visibleTo;
  const hasHover = hoveredIndex >= 0;
  const distance = hasHover ? Math.min(TICK_WAVE_MAX_DISTANCE, Math.abs(index - hoveredIndex)) : TICK_WAVE_MAX_DISTANCE;
  const width = hasHover
    ? Math.max(TICK_BAR_MIN_WIDTH, RAIL_TICK_WIDTH - distance * TICK_WAVE_STEP)
    : TICK_BAR_MIN_WIDTH;
  const emphasized = hasHover ? distance === 0 : isVisible;
  return {
    width,
    opacity: emphasized ? TICK_OPACITY_EMPHASIZED : TICK_OPACITY_DIM,
    version: distance * 4 + (isVisible ? 2 : 0) + (hasHover ? 1 : 0),
  };
}

function buildRowVersions(count: number, visibleFrom: number, visibleTo: number, hoveredIndex: number): number[] {
  const versions = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    versions[i] = tickState(i, visibleFrom, visibleTo, hoveredIndex).version;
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
  const { visibleFrom, visibleTo, hoveredIndex, onHoverChange, onJump } = options;
  const onHover = view.Handler((ev) => {
    if (ev.entered === true) onHoverChange(index);
  });

  const onPress = view.Handler(() => {
    onJump(turn);
  });

  const tick = tickState(index, visibleFrom, visibleTo, hoveredIndex);
  const trigger = ui.row(
    TICK_ROW_BASE,
    {
      key: `turn-${turn.id}`,
      label: `#${turn.index} ${turn.prompt}`,
      onHover,
      onPress,
    },
    [
      // Leading spacer keeps the tick right-anchored so the hover wave grows leftward.
      tick.width < RAIL_TICK_WIDTH ? ui.box({ w: RAIL_TICK_WIDTH - tick.width, h: TICK_BAR_HEIGHT }) : null,
      ui.box({
        w: tick.width,
        h: TICK_BAR_HEIGHT,
        radius: 1,
        fill: "text-base",
        opacity: tick.opacity,
      }),
    ],
  );

  // Memoize preview content independently of `hoveredIndex` so hover wave updates never re-format tooltip cards.
  const previewVersion = `${previewBaseVersion}|${turn.prompt.length}:${turn.prompt}|${turn.reply ?? ""}`;
  const preview = view.Memo(`turn-preview-${turn.id}`, previewVersion, () => renderPreviewContent(turn));

  return ui.tooltip(
    {
      key: `turn-tip-${turn.id}`,
      w: "full",
      side: "left",
      align: "center",
      gap: 10,
    },
    [trigger, preview],
  );
}

/**
 * Renders the floating rail in `window.overlay`.
 * The outer column intentionally has no fill or event handlers so clicks
 * anywhere outside the rail pass through to the host timeline.
 */
export function renderNavigationRail(view: View, options: RailRenderOptions): UiNode {
  const {
    sessionId,
    turns,
    turnsVersion,
    themeId,
    activeIndex,
    visibleFrom,
    visibleTo,
    hoveredIndex,
    pointerInRail,
    pinRight,
    i18n,
    onRailHoverChange,
    onJump,
    onStepTurn,
  } = options;

  const previewBaseVersion = `${themeId}|${view.dark ? 1 : 0}`;
  const listBaseVersion = `${sessionId}|${turnsVersion}|${i18n.Locale().id}|${previewBaseVersion}`;
  const turnsListVersion = `${listBaseVersion}|${activeIndex}|${visibleFrom}:${visibleTo}|${hoveredIndex}|${pointerInRail ? 1 : 0}`;
  const contentHeight = turns.length > 0 ? turns.length * TICK_ROW_HEIGHT + (turns.length - 1) * TICK_ROW_GAP : 0;
  const listHeight = Math.min(contentHeight, RAIL_MAX_LIST_HEIGHT);
  const scrollToIndex = !pointerInRail && activeIndex >= 0 ? activeIndex : undefined;

  // Wrap `ui.virtualList` in a container so `view.Memo` does not overwrite the list's key
  // (preserving per-session scrollToIndex tracking in the host).
  const turnsList = view.Memo("rail-turns-scroll", turnsListVersion, () =>
    ui.col({ w: "full", minH: 0, shrink: true }, [
      ui.virtualList({
        key: `rail-turns-vlist-${sessionId}`,
        w: "full",
        h: listHeight,
        minH: 0,
        shrink: true,
        count: turns.length,
        estimatedRowHeight: TICK_ROW_HEIGHT,
        gap: TICK_ROW_GAP,
        version: listBaseVersion,
        rowVersions: buildRowVersions(turns.length, visibleFrom, visibleTo, hoveredIndex),
        rowKey: (index) => turns[index]?.id ?? String(index),
        renderRow: (index) => {
          const turn = turns[index];
          if (turn === undefined) return ui.box({ w: "full", h: TICK_ROW_HEIGHT });
          return renderTurnItem(view, turn, index, previewBaseVersion, options);
        },
        scrollToIndex,
      }),
    ]),
  );

  // `ui.frame` is required for keyboard handling (`keys` / `onKey`); `ui.box` does not accept them.
  const rail = ui.frame(
    RAIL_CONTAINER_BASE,
    {
      key: "nav-rail-card",
      w: RAIL_WIDTH,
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
    [turnsList],
  );

  return ui.col(
    {
      key: "nav-rail-overlay",
      pin: {
        right: pinRight,
        top: OVERLAY_TOP_INSET,
        bottom: OVERLAY_BOTTOM_INSET,
      },
      justify: "center",
    },
    [rail],
  );
}
