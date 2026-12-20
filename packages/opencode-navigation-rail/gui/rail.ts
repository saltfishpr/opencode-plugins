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
  w: RAIL_WIDTH,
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
  justify: "end",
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

export type RailNavAction =
  | { readonly kind: "jump"; readonly turn: RailTurn }
  | { readonly kind: "step"; readonly direction: -1 | 1 }
  | { readonly kind: "edge"; readonly to: "first" | "last" };

export interface RailLabels {
  readonly rail: string;
  readonly emptyPrompt: string;
}

export interface RailRenderOptions {
  readonly sessionKey: string;
  readonly turns: readonly RailTurn[];
  readonly listVersion: string;
  readonly listBaseVersion: string;
  readonly previewVersion: string;
  readonly activeIndex: number;
  readonly hoveredIndex: number;
  readonly pointerInRail: boolean;
  readonly pinRight: number;
  readonly labels: RailLabels;
  readonly onHoverChange: (index: number) => void;
  readonly onRailHoverChange: (entered: boolean) => void;
  readonly onNavigate: (action: RailNavAction) => void;
}

// The host wraps text at whitespace and CJK boundaries but lets long Latin tokens run past the
// 280px preview card, so insert zero-width break opportunities inside long unbroken runs.
const PREVIEW_BREAK_CHUNK = /\S{16}/gu;

function addSoftBreaks(text: string): string {
  return text.replace(PREVIEW_BREAK_CHUNK, "$&\u200B");
}

function renderPreviewContent(promptText: string, reply: string | undefined): UiNode {
  const children: UiNode[] = [ui.text(addSoftBreaks(promptText), PREVIEW_PROMPT)];

  if (reply !== undefined && reply !== "") {
    children.push(ui.text(addSoftBreaks(reply), PREVIEW_REPLY_TEXT));
  }

  return ui.col(PREVIEW_BOX, children);
}

interface TickState {
  readonly width: number;
  readonly opacity: number;
  readonly version: number;
}

function tickState(index: number, activeIndex: number, hoveredIndex: number): TickState {
  const isActive = index === activeIndex;
  const hasHover = hoveredIndex >= 0;
  const distance = hasHover ? Math.min(TICK_WAVE_MAX_DISTANCE, Math.abs(index - hoveredIndex)) : TICK_WAVE_MAX_DISTANCE;
  const width = hasHover
    ? Math.max(TICK_BAR_MIN_WIDTH, RAIL_TICK_WIDTH - distance * TICK_WAVE_STEP)
    : TICK_BAR_MIN_WIDTH;
  const emphasized = hasHover ? distance === 0 : isActive;
  return {
    width,
    opacity: emphasized ? TICK_OPACITY_EMPHASIZED : TICK_OPACITY_DIM,
    version: width * 2 + (emphasized ? 1 : 0),
  };
}

function buildRowVersions(count: number, activeIndex: number, hoveredIndex: number): number[] {
  const versions = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    versions[i] = tickState(i, activeIndex, hoveredIndex).version;
  }
  return versions;
}

function renderTurnItem(view: View, turn: RailTurn, index: number, options: RailRenderOptions): UiNode {
  const { activeIndex, hoveredIndex, previewVersion, labels, onHoverChange, onNavigate } = options;
  const promptText = turn.prompt || labels.emptyPrompt;
  const onHover = view.Handler((ev) => {
    if (ev.entered === true) onHoverChange(index);
  });

  const onPress = view.Handler(() => {
    onNavigate({ kind: "jump", turn });
  });

  const tick = tickState(index, activeIndex, hoveredIndex);
  const trigger = ui.row(
    TICK_ROW_BASE,
    {
      key: `turn-${turn.id}`,
      label: `#${turn.index} ${promptText}`,
      onHover,
      onPress,
    },
    [
      // Right-anchor the tick through the row's `justify` so the hover wave grows leftward
      // without changing the row's child count across hover transitions.
      ui.box({
        key: "tick",
        w: tick.width,
        h: TICK_BAR_HEIGHT,
        radius: 1,
        fill: "text-base",
        opacity: tick.opacity,
      }),
    ],
  );

  // Memoize preview content independently of `activeIndex`, `hoveredIndex`, and global list version
  // so streaming updates only rebuild changed turns and locale changes only rebuild empty prompts.
  const itemPreviewVersion = `${previewVersion}|${promptText.length}:${promptText}|${turn.reply ?? ""}`;
  const preview = view.Memo(`turn-preview-${turn.id}`, itemPreviewVersion, () =>
    renderPreviewContent(promptText, turn.reply),
  );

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
    sessionKey,
    turns,
    listVersion,
    listBaseVersion,
    activeIndex,
    hoveredIndex,
    pointerInRail,
    pinRight,
    labels,
    onRailHoverChange,
    onNavigate,
  } = options;

  const contentHeight = turns.length > 0 ? turns.length * TICK_ROW_HEIGHT + (turns.length - 1) * TICK_ROW_GAP : 0;
  const listHeight = Math.min(contentHeight, RAIL_MAX_LIST_HEIGHT);
  const scrollToIndex = !pointerInRail && activeIndex >= 0 ? activeIndex : undefined;

  // Wrap `ui.virtualList` in a container so `view.Memo` does not overwrite the list's key
  // (preserving per-session scrollToIndex tracking in the host).
  const turnsList = view.Memo("rail-turns-scroll", listVersion, () =>
    ui.col({ w: "full", minH: 0, shrink: true }, [
      ui.virtualList({
        key: `rail-turns-vlist-${sessionKey}`,
        w: "full",
        h: listHeight,
        minH: 0,
        shrink: true,
        count: turns.length,
        estimatedRowHeight: TICK_ROW_HEIGHT,
        gap: TICK_ROW_GAP,
        version: listBaseVersion,
        rowVersions: buildRowVersions(turns.length, activeIndex, hoveredIndex),
        rowKey: (index) => turns[index]?.id ?? String(index),
        renderRow: (index) => {
          const turn = turns[index];
          if (turn === undefined) return ui.box({ w: "full", h: TICK_ROW_HEIGHT });
          return renderTurnItem(view, turn, index, options);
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
      label: labels.rail,
      keys: ["ArrowUp", "ArrowDown", "Home", "End"],
      onKey: view.Handler((ev) => {
        if (ev.keyName === "ArrowUp") {
          onNavigate({ kind: "step", direction: -1 });
        } else if (ev.keyName === "ArrowDown") {
          onNavigate({ kind: "step", direction: 1 });
        } else if (ev.keyName === "Home") {
          onNavigate({ kind: "edge", to: "first" });
        } else if (ev.keyName === "End") {
          onNavigate({ kind: "edge", to: "last" });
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
