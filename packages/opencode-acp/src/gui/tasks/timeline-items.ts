import { makeCompactionExpandKey, makeThoughtExpandKey } from "../store/scope-keys";
import type {
  ContentBlockDto,
  PlanEntryDto,
  TimelineAgentMessageItemDto,
  TimelineAgentThoughtItemDto,
  TimelineCompactionItemDto,
  TimelinePlanItemDto,
  TimelineSessionMessageItemDto,
  TimelineUserMessageItemDto,
} from "../types";
import { renderContentBlock } from "./content-block";
import type { TimelineRenderContext } from "./timeline-context";
import { ERROR_CARD_STYLE, META_MONO, META_TEXT } from "./timeline-styles";

const ui = require("@opencode/ui");

type ContentSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "block"; readonly block: Exclude<ContentBlockDto, { type: "text" }> };

type RichMessage =
  TimelineAgentMessageItemDto | TimelineAgentThoughtItemDto | TimelineCompactionItemDto | TimelineSessionMessageItemDto;

const MESSAGE_PREFIX = {
  user_message: "acp-user",
  agent_message: "acp-agent",
  agent_thought: "acp-thought",
  compaction: "acp-comp",
  session_message: "acp-smsg",
} as const;

const CARD_STYLE = Object.freeze({
  w: "full" as const,
  pad: 10,
  radius: 8,
  gap: 8,
  fill: "surface-1" as const,
  border: "border-weak" as const,
  borderWidth: 1,
});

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
  if (line.length <= maxLen) return line;
  return `${line.slice(0, maxLen - 1)}…`;
}

export function messageBlockPrefix(item: RichMessage | TimelineUserMessageItemDto): string {
  return `${MESSAGE_PREFIX[item.type]}-${item.seq}-`;
}

function renderMessageContent(ctx: TimelineRenderContext, item: RichMessage, streaming = false): UiNode[] {
  const segments =
    item.type === "compaction"
      ? groupContentBlocks(item.summary ?? [], item.summaryText)
      : groupContentBlocks(item.content, item.text);
  const compact = item.type === "agent_thought" || item.type === "compaction";
  const prefix = messageBlockPrefix(item);
  return segments.map((segment, index) => {
    const key = `${prefix}seg-${index}`;
    if (segment.kind === "block") return renderContentBlock(ctx, key, segment.block, true);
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
    const prefix = messageBlockPrefix(item);
    children.push(
      ui.row(
        { key: `acp-user-att-${item.seq}`, w: "full", gap: 6, wrap: true },
        nonTextBlocks.map((block, idx) => renderContentBlock(ctx, `${prefix}att-${idx}`, block, false)),
      ),
    );
  }

  if (item.text.length > 0) {
    children.push(
      ui.frame(
        {
          key: `acp-user-bubble-${item.seq}`,
          w: "full",
          px: 12,
          py: 8,
          radius: 8,
          fill: "surface-2",
          border: "border-weak",
          borderWidth: 1,
          opacity: item.optimistic ? 0.72 : 1,
        },
        [
          ui.text(item.text, {
            size: 13,
            lineHeight: 20,
            color: "text-strong",
            wrap: true,
            selectable: true,
            dir: "auto",
          }),
        ],
      ),
    );
  }

  return ui.col({ key: `acp-tl-user-${item.seq}`, w: "full", gap: 6 }, children);
}

export function renderAgentMessage(
  ctx: TimelineRenderContext,
  item: TimelineAgentMessageItemDto,
  streaming: boolean,
): UiNode {
  return ui.col({ key: `acp-tl-agent-${item.seq}`, w: "full", gap: 8 }, renderMessageContent(ctx, item, streaming));
}

export function renderAgentThought(ctx: TimelineRenderContext, item: TimelineAgentThoughtItemDto): UiNode {
  const { I18n, view, state, taskScope } = ctx;
  const expandKey = makeThoughtExpandKey(taskScope, item.seq);
  const expanded = state.isExpanded(expandKey, false);
  const preview = summarizeInlineText(item.text, 84);

  const thoughtLabel = preview.length > 0 ? `${I18n.T("timeline.thought")}: ${preview}` : I18n.T("timeline.thought");

  const children: UiNode[] = [
    ui.row(
      {
        key: `acp-thought-trigger-${item.seq}`,
        role: "button",
        label: thoughtLabel,
        w: "full",
        gap: 6,
        align: "center",
        px: 6,
        py: 4,
        radius: 5,
        hover: "surface-hover",
        cursor: "pointer",
        onPress: view.Handler(() => {
          state.toggleExpanded(expandKey, false);
        }),
      },
      [
        ui.text(I18n.T("timeline.thought"), { size: 12, weight: "medium", color: "text-weak", noWrap: true }),
        !expanded && preview.length > 0
          ? ui.text(preview, { size: 12, color: "text-muted", truncate: true, grow: 1, shrink: true, dir: "auto" })
          : null,
        ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
      ],
    ),
  ];

  if (expanded && (item.content.length > 0 || item.text.length > 0)) {
    children.push(
      ui.row({ key: `acp-thought-body-${item.seq}`, w: "full", pl: 12, pt: 4, pb: 4, gap: 8 }, [
        ui.box({ w: 2, fill: "border-weak", radius: 1, shrink: false }),
        ui.col({ grow: 1, minW: 0, gap: 6 }, renderMessageContent(ctx, item)),
      ]),
    );
  }

  return ui.col({ key: `acp-tl-thought-${item.seq}`, w: "full" }, children);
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
  if (item.plan.type === "items") {
    const total = item.plan.entries.length;
    const done = item.plan.entries.filter((e) => e.status === "completed").length;
    metaText = I18n.T("timeline.plan.progress", { done, total });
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
    body,
  ]);
}

export function renderCompaction(ctx: TimelineRenderContext, item: TimelineCompactionItemDto): UiNode {
  const { I18n, view, state, taskScope } = ctx;
  const label =
    item.status === "in_progress"
      ? I18n.T("timeline.compaction.inProgress")
      : item.status === "failed"
        ? I18n.T("timeline.compaction.failed")
        : I18n.T("timeline.compaction.title");
  const hasSummary = item.summaryText.trim().length > 0 || item.summary?.some((block) => block.type !== "text");
  const expandKey = makeCompactionExpandKey(taskScope, item.seq);
  const expanded = hasSummary && state.isExpanded(expandKey, false);

  const children: UiNode[] = [
    ui.row(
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
              state.toggleExpanded(expandKey, false);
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
          hasSummary ? ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }) : null,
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

  if (expanded) {
    children.push(
      ui.row({ key: `acp-comp-sum-${item.seq}`, w: "full", pl: 12, pt: 4, gap: 8 }, [
        ui.box({ w: 2, fill: "border-weak", radius: 1, shrink: false }),
        ui.col({ grow: 1, minW: 0, gap: 6 }, renderMessageContent(ctx, item)),
      ]),
    );
  }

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
