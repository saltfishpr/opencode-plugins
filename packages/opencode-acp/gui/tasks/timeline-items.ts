import type {
  ContentBlockDto,
  PlanEntryDto,
  TimelineAgentMessageItemDto,
  TimelineAgentThoughtItemDto,
  TimelineCompactionItemDto,
  TimelinePlanItemDto,
  TimelineSessionMessageItemDto,
  TimelineUserMessageItemDto,
} from "../../src/rpc";
import { renderContentBlock } from "./content-block";
import { ERROR_CARD_STYLE, META_MONO, META_TEXT, type TimelineRenderContext } from "./format";

const ui = require("@opencode/ui");

type ContentSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "block"; readonly block: Exclude<ContentBlockDto, { type: "text" }> };

type RichMessage =
  TimelineAgentMessageItemDto | TimelineAgentThoughtItemDto | TimelineCompactionItemDto | TimelineSessionMessageItemDto;

const CARD_STYLE = Object.freeze({
  w: "full" as const,
  pad: 10,
  radius: 8,
  gap: 8,
  fill: "surface-1" as const,
  border: "border-weak" as const,
  borderWidth: 1,
});
const USER_BUBBLE_STYLE = Object.freeze({
  w: "full" as const,
  px: 12,
  py: 8,
  radius: 8,
  fill: "surface-2" as const,
  border: "border-weak" as const,
  borderWidth: 1,
});
const USER_TEXT_STYLE = Object.freeze({
  w: "full" as const,
  size: 13,
  lineHeight: 20,
  color: "text-strong" as const,
  wrap: true,
  selectable: true,
  dir: "auto" as const,
});
const COPY_FOOTER_STYLE = Object.freeze({
  w: "full" as const,
  h: 24,
  align: "center" as const,
});
const COPY_BTN_STYLE = Object.freeze({
  role: "button" as const,
  helpSide: "top" as const,
  w: 24,
  h: 24,
  center: true,
  radius: 6,
  hover: "surface-hover" as const,
  press: "surface-press" as const,
  hoverTransition: "instant" as const,
  cursor: "pointer" as const,
});
const COPY_ICON_STYLE = Object.freeze({ size: 14, color: "icon-weak" as const });

function renderCopyRow(
  ctx: TimelineRenderContext,
  kind: "user" | "agent",
  seq: number,
  text: string,
  alignEnd: boolean,
): UiNode {
  const taskId = ctx.state.selectedTaskId(ctx.target.key) ?? "";
  const copyKey = `${ctx.target.key}\n${taskId}\n${kind}\n${seq}`;
  const copied = ctx.isCopied(copyKey);
  const label = ctx.I18n.T(copied ? "timeline.copied" : "timeline.copy");
  return ui.row(
    COPY_FOOTER_STYLE,
    {
      key: `acp-${kind}-copy-row-${seq}`,
      justify: alignEnd ? "end" : "start",
      revealOnHover: !copied,
    },
    [
      ui.row(
        COPY_BTN_STYLE,
        {
          key: `acp-${kind}-copy-btn-${seq}`,
          ml: alignEnd ? undefined : -2,
          label,
          help: label,
          helpOpen: copied,
          onPress: ctx.view.Handler(() => {
            ctx.copyText(seq, copyKey, text);
          }),
        },
        [ui.icon(copied ? "check" : "outline-copy", COPY_ICON_STYLE)],
      ),
    ],
  );
}

function groupContentBlocks(blocks: readonly ContentBlockDto[], fallbackText: string): ContentSegment[] {
  if (blocks.length === 0) {
    return fallbackText.length > 0 ? [{ kind: "text", text: fallbackText }] : [];
  }

  const segments: ContentSegment[] = [];
  let pendingText = "";
  const flushText = () => {
    if (pendingText.length > 0) {
      segments.push({ kind: "text", text: pendingText });
      pendingText = "";
    }
  };

  for (const block of blocks) {
    if (block.type === "text") {
      pendingText += block.text;
    } else {
      flushText();
      segments.push({ kind: "block", block });
    }
  }
  flushText();
  return segments;
}

function summarizeInlineText(text: string, maxLen = 84): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= maxLen ? line : `${line.slice(0, maxLen - 1)}…`;
}

function renderMessageContent(ctx: TimelineRenderContext, item: RichMessage, streaming = false): UiNode[] {
  const segments =
    item.type === "compaction"
      ? groupContentBlocks(item.summary ?? [], item.summaryText)
      : groupContentBlocks(item.content, item.text);
  const compact = item.type === "agent_thought" || item.type === "compaction";
  return segments.map((segment, index) => {
    const key = `acp-${item.type}-${item.seq}-seg-${index}`;
    if (segment.kind === "block") return renderContentBlock(ctx, item.seq, key, segment.block, true);
    return ui.markdown({
      key,
      source: segment.text,
      size: compact ? 12 : 13,
      lineHeight: compact ? 18 : 20,
      selectable: true,
      streaming: streaming && index === segments.length - 1,
      w: "full",
    });
  });
}

export function renderUserMessage(ctx: TimelineRenderContext, item: TimelineUserMessageItemDto): UiNode {
  const nonTextBlocks = item.content.filter(
    (block): block is Exclude<ContentBlockDto, { type: "text" }> => block.type !== "text",
  );
  const children: UiNode[] = [];

  if (nonTextBlocks.length > 0) {
    children.push(
      ui.row(
        { key: `acp-user-att-${item.seq}`, w: "full", gap: 6, wrap: true },
        nonTextBlocks.map((block, idx) =>
          renderContentBlock(ctx, item.seq, `acp-user-${item.seq}-att-${idx}`, block, false),
        ),
      ),
    );
  }

  const canCopy = item.text.length > 0;
  if (canCopy) {
    children.push(
      ui.col(USER_BUBBLE_STYLE, { key: `acp-user-bubble-${item.seq}`, opacity: item.optimistic ? 0.72 : 1 }, [
        ui.text(item.text, USER_TEXT_STYLE, { key: `acp-user-text-${item.seq}` }),
      ]),
    );
    children.push(renderCopyRow(ctx, "user", item.seq, item.text, true));
  }

  return ui.col({ key: `acp-tl-user-${item.seq}`, w: "full", gap: 4, hoverGroup: canCopy }, children);
}

export function renderAgentMessage(
  ctx: TimelineRenderContext,
  item: TimelineAgentMessageItemDto,
  streaming: boolean,
): UiNode {
  const children = renderMessageContent(ctx, item, streaming);
  const canCopy = !streaming && item.text.length > 0;
  if (canCopy) {
    children.push(renderCopyRow(ctx, "agent", item.seq, item.text, false));
  }
  return ui.col({ key: `acp-tl-agent-${item.seq}`, w: "full", gap: 6, hoverGroup: canCopy }, children);
}

export function renderAgentThought(ctx: TimelineRenderContext, item: TimelineAgentThoughtItemDto): UiNode {
  const { I18n, view, state } = ctx;
  const expandKey = `thought:${item.seq}`;
  const expanded = state.isExpanded(expandKey, false);
  const preview = summarizeInlineText(item.text, 84);
  const thoughtLabel = preview.length > 0 ? `${I18n.T("timeline.thought")}: ${preview}` : I18n.T("timeline.thought");

  const body: UiNode[] = [];
  if (expanded && (item.content.length > 0 || item.text.length > 0)) {
    body.push(
      ui.row({ key: `acp-thought-body-${item.seq}`, w: "full", pl: 12, pt: 4, pb: 4, gap: 8 }, [
        ui.box({ w: 2, fill: "border-weak", radius: 1, shrink: false }),
        ui.col({ grow: 1, minW: 0, gap: 6 }, renderMessageContent(ctx, item)),
      ]),
    );
  }

  return ui.col({ key: `acp-tl-thought-${item.seq}`, w: "full" }, [
    ui.collapsible(
      {
        key: `acp-thought-trigger-${item.seq}`,
        w: "full",
        title: expanded ? I18n.T("timeline.thought") : thoughtLabel,
        open: expanded,
        icon: expanded ? "chevron-down" : "chevron-right",
        ghost: true,
        size: "small",
        onToggle: view.Handler(() => {
          state.toggleExpanded(item.seq, expandKey, false);
        }),
      },
      body,
    ),
  ]);
}

function renderPlanEntry(entry: PlanEntryDto, key: string): UiNode {
  const marker =
    entry.status === "completed"
      ? ui.icon("circle-check", { size: 13, color: "status-success" })
      : entry.status === "in_progress"
        ? ui.loader({ size: 12 })
        : ui.box({ w: 6, h: 6, radius: 3, fill: "border-strong", ml: 3, mr: 3 });

  return ui.row({ key, w: "full", gap: 8, align: "center" }, [
    marker,
    ui.text(entry.content, {
      size: 12,
      lineHeight: 18,
      color: entry.status === "completed" ? "text-muted" : "text-base",
      wrap: true,
      grow: 1,
      minW: 0,
      dir: "auto",
    }),
  ]);
}

export function renderPlan(I18n: I18nService, item: TimelinePlanItemDto): UiNode {
  let metaText: string | undefined;
  let progress: UiNode | null = null;
  if (item.plan.type === "items") {
    const total = item.plan.entries.length;
    const done = item.plan.entries.filter((e) => e.status === "completed").length;
    metaText = I18n.T("timeline.plan.progress", { done, total });
    if (total > 0) {
      progress = ui.progressBar({
        key: `acp-plan-progress-${item.seq}`,
        w: "full",
        value: done,
        max: total,
        tone: done === total ? "success" : "accent",
        height: 4,
        label: metaText,
      });
    }
  } else if (item.plan.path) {
    metaText = item.plan.path;
  }

  const body =
    item.plan.type === "items"
      ? ui.col(
          { key: `acp-plan-list-${item.seq}`, w: "full", gap: 5 },
          item.plan.entries.map((entry, idx) => renderPlanEntry(entry, `acp-plan-${item.seq}-${idx}`)),
        )
      : ui.markdown({
          key: `acp-plan-md-${item.seq}`,
          source: item.plan.content,
          size: 12,
          lineHeight: 18,
          selectable: true,
          w: "full",
        });

  return ui.frame(CARD_STYLE, { key: `acp-tl-plan-${item.seq}` }, [
    ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.icon("checklist", { size: 13, color: "icon-weak" }),
      ui.text(I18n.T("timeline.plan.title"), { size: 12, weight: "semibold", color: "text-strong" }),
      metaText !== undefined ? ui.text(metaText, META_TEXT, { dir: "auto" }) : null,
    ]),
    progress,
    body,
  ]);
}

export function renderCompaction(ctx: TimelineRenderContext, item: TimelineCompactionItemDto): UiNode {
  const { I18n, view, state } = ctx;
  const label =
    item.status === "in_progress"
      ? I18n.T("timeline.compaction.inProgress")
      : item.status === "failed"
        ? I18n.T("timeline.compaction.failed")
        : I18n.T("timeline.compaction.title");
  const hasSummary =
    item.summaryText.trim().length > 0 || Boolean(item.summary?.some((block) => block.type !== "text"));
  const expandKey = `compaction:${item.seq}`;
  const expanded = hasSummary && state.isExpanded(expandKey, false);
  const summary: UiNode[] = expanded
    ? [
        ui.row({ key: `acp-comp-sum-${item.seq}`, w: "full", pl: 12, pt: 4, gap: 8 }, [
          ui.box({ w: 2, fill: "border-weak", radius: 1, shrink: false }),
          ui.col({ grow: 1, minW: 0, gap: 6 }, renderMessageContent(ctx, item)),
        ]),
      ]
    : [];

  const useCollapsible = hasSummary && item.status === "completed";
  const children: UiNode[] = [
    useCollapsible
      ? ui.collapsible(
          {
            key: `acp-comp-bar-${item.seq}`,
            w: "full",
            title: label,
            open: expanded,
            icon: expanded ? "chevron-down" : "chevron-right",
            ghost: true,
            size: "small",
            onToggle: view.Handler(() => {
              state.toggleExpanded(item.seq, expandKey, false);
            }),
          },
          summary,
        )
      : ui.row(
          {
            key: `acp-comp-bar-${item.seq}`,
            role: hasSummary ? "button" : undefined,
            label: hasSummary ? label : undefined,
            w: "full",
            gap: 8,
            align: "center",
            py: 4,
            cursor: hasSummary ? "pointer" : "default",
            onPress: hasSummary
              ? view.Handler(() => {
                  state.toggleExpanded(item.seq, expandKey, false);
                })
              : undefined,
          },
          [
            ui.box({ grow: 1, h: 1, fill: "border-weak" }),
            ui.row({ gap: 5, align: "center", shrink: false }, [
              item.status === "in_progress" ? ui.loader({ size: 12 }) : null,
              item.status === "failed" ? ui.icon("circle-exclamation", { size: 13, color: "status-danger" }) : null,
              ui.text(label, {
                size: 11,
                color: item.status === "failed" ? "status-danger" : "text-muted",
                noWrap: true,
              }),
              hasSummary
                ? ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" })
                : null,
            ]),
            ui.box({ grow: 1, h: 1, fill: "border-weak" }),
          ],
        ),
  ];

  if (item.error) {
    children.push(
      ui.frame(ERROR_CARD_STYLE, { key: `acp-comp-err-${item.seq}` }, [
        ui.text(item.error, {
          size: 12,
          mono: true,
          color: "text-base",
          wrap: true,
          selectable: true,
          dir: "auto",
          role: "alert",
        }),
      ]),
    );
  }

  if (!useCollapsible) children.push(...summary);

  return ui.col({ key: `acp-tl-comp-${item.seq}`, w: "full", gap: 4 }, children);
}

export function renderSessionMessage(ctx: TimelineRenderContext, item: TimelineSessionMessageItemDto): UiNode {
  return ui.frame(CARD_STYLE, { key: `acp-tl-smsg-${item.seq}` }, [
    ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.icon("speech-bubble", { size: 13, color: "icon-weak" }),
      ui.text(ctx.I18n.T("timeline.sessionMessage.title"), { size: 12, weight: "semibold", color: "text-strong" }),
      item.senderSessionId ? ui.text(item.senderSessionId, META_MONO) : null,
    ]),
    ...renderMessageContent(ctx, item),
  ]);
}
