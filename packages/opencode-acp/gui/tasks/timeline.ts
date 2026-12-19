import type { TimelineItemDto } from "../../src/rpc";
import { isTaskActive } from "../store/acp-state";
import {
  ERROR_CARD_STYLE,
  formatTaskTitle,
  formatTaskUsage,
  formatUsageTooltip,
  META_MONO,
  META_TEXT,
  renderStatusBadge,
  type TimelineRenderContext,
} from "./format";
import {
  renderAgentMessage,
  renderAgentThought,
  renderCompaction,
  renderPlan,
  renderSessionMessage,
  renderUserMessage,
} from "./timeline-items";
import { renderToolCall } from "./tool-call";

const ui = require("@opencode/ui");

const HEADER_TITLE = Object.freeze({
  size: 13,
  weight: "semibold" as const,
  color: "text-strong" as const,
  truncate: true,
});

function renderTimelineItem(
  ctx: TimelineRenderContext,
  agentId: string | undefined,
  item: TimelineItemDto,
  isLastAndActive: boolean,
): UiNode {
  switch (item.type) {
    case "user_message":
      return renderUserMessage(ctx, item);
    case "agent_message":
      return renderAgentMessage(ctx, item, isLastAndActive);
    case "agent_thought":
      return renderAgentThought(ctx, item);
    case "tool_call":
      return renderToolCall(ctx, item, agentId);
    case "plan":
      return renderPlan(ctx.I18n, item);
    case "compaction":
      return renderCompaction(ctx, item);
    case "session_message":
      return renderSessionMessage(ctx, item);
  }
}

export function renderTaskTimeline(ctx: TimelineRenderContext, taskId: string, appearanceVersion: string): UiNode {
  const { I18n, view, state, target } = ctx;

  const tl = state.getTimeline(target, taskId);
  const task = state.getTask(target.key, taskId) ?? tl.fetchedTask;
  const active = task !== undefined && isTaskActive(task.status);
  const stopping = state.isStopping(target.key, taskId);
  const srvStatus = state.serverStatus(target.serverId);

  const titleText = task !== undefined ? formatTaskTitle(task, I18n) : I18n.T("tasks.untitled");

  const headerChildren: UiNode[] = [
    ui.iconButton({
      key: "acp-detail-back",
      icon: "arrow-left",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("tasks.backToList"),
      help: I18n.T("tasks.backToList"),
      onPress: view.Handler(() => state.clearSelectedTask(target.key)),
    }),
    ui.text(titleText, HEADER_TITLE, { grow: 1, shrink: true, minW: 0, dir: "auto", help: titleText }),
  ];

  if (task !== undefined) {
    headerChildren.push(renderStatusBadge(task.status, I18n, "acp-detail-status"));
  }

  if (active) {
    headerChildren.push(
      ui.iconButton({
        key: "acp-detail-stop",
        icon: "close",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("tasks.stop"),
        help: I18n.T("tasks.stop"),
        disabled: stopping,
        onPress: view.Handler(() => {
          void state.stopTask(target, taskId);
        }),
      }),
    );
  }

  const metaParts: UiNode[] = [];
  if (task !== undefined) {
    metaParts.push(ui.text(task.agentName, META_TEXT, { dir: "auto" }));
    if (task.model) {
      metaParts.push(ui.text("·", META_TEXT));
      metaParts.push(ui.text(task.model, META_MONO, { dir: "auto" }));
    }
    if (task.thinkingLevel) {
      metaParts.push(ui.text("·", META_TEXT));
      metaParts.push(ui.text(task.thinkingLevel, META_TEXT, { dir: "auto" }));
    }
    if (task.pendingPermissions > 0) {
      metaParts.push(ui.text("·", META_TEXT));
      metaParts.push(
        ui.text(I18n.T("tasks.waitingPermissions", { count: task.pendingPermissions }), {
          size: 11,
          weight: "medium",
          color: "status-warning",
          noWrap: true,
        }),
      );
    }
  }

  const metaRow =
    task !== undefined
      ? ui.row({ key: "acp-detail-meta", w: "full", align: "center", justify: "between", gap: 8, px: 12, pb: 8 }, [
          ui.row({ gap: 5, align: "center", wrap: true, grow: 1, shrink: true, minW: 0 }, metaParts),
          task.usage != null
            ? ui.text(formatTaskUsage(task.usage), {
                size: 11,
                mono: true,
                color: "text-muted",
                noWrap: true,
                help: formatUsageTooltip(task.usage, I18n),
              })
            : null,
        ])
      : null;

  const bodyChildren: UiNode[] = [];

  if (tl.status === "loading") {
    bodyChildren.push(
      ui.row(
        {
          key: "acp-tl-loading-banner",
          w: "full",
          gap: 8,
          align: "center",
          py: 6,
          px: 8,
          radius: 6,
          fill: "surface-1",
        },
        [ui.loader({ size: 12 }), ui.text(I18n.T("timeline.loadingHistory"), { size: 12, color: "text-muted" })],
      ),
    );
  }

  if (tl.status === "error") {
    const errMsg = !srvStatus.compatible
      ? I18n.T("incompatible")
      : !srvStatus.connected
        ? I18n.T("tasks.offline")
        : tl.notFound
          ? I18n.T("timeline.notFound")
          : tl.error || I18n.T("timeline.historyError");
    const canRetry = srvStatus.connected && srvStatus.compatible && !tl.notFound;

    bodyChildren.push(
      ui.frame(
        {
          key: "acp-tl-history-err",
          direction: "row",
          w: "full",
          gap: 8,
          align: "center",
          px: 10,
          py: 8,
          radius: 6,
          fill: "status-danger-bg",
          border: "status-danger",
          borderWidth: 1,
        },
        [
          ui.icon("circle-exclamation", { size: 14, color: "status-danger" }),
          ui.text(errMsg, { size: 12, color: "text-base", wrap: true, grow: 1, minW: 0, dir: "auto", role: "alert" }),
          canRetry
            ? ui.button({
                key: "acp-tl-retry",
                text: I18n.T("tasks.retry"),
                size: "small",
                variant: "ghost",
                onPress: view.Handler(() => {
                  state.retryTimeline(target, taskId);
                }),
              })
            : null,
        ],
      ),
    );
  }

  const items = tl.state?.items ?? [];
  const epoch = tl.state?.epoch ?? "";
  const streamingIndex = active ? items.length - 1 : -1;
  bodyChildren.push(
    ...ui.each(
      items as TimelineItemDto[],
      (item) => `acp-tl-item-${target.key}-${taskId}-${epoch}-${item.seq}`,
      (item, index) =>
        `${tl.itemVersion(item.seq)}|${appearanceVersion}|${index === streamingIndex ? 1 : 0}|${state.resources.imageStateForSeq(item.seq)}|${state.resources.diffVersionForSeq(item.seq)}`,
      (item, index) => renderTimelineItem(ctx, task?.agentId, item, index === streamingIndex),
    ),
  );

  if (items.length === 0 && tl.status === "ready") {
    bodyChildren.push(
      ui.row({ key: "acp-tl-empty", w: "full", py: 28, gap: 8, align: "center", justify: "center" }, [
        active ? ui.loader({ size: 14 }) : null,
        ui.text(I18n.T(active ? "timeline.waitingOutput" : "timeline.empty"), { size: 13, color: "text-muted" }),
      ]),
    );
  }

  if (task?.status === "failed" && task.error) {
    bodyChildren.push(
      ui.frame(ERROR_CARD_STYLE, { key: "acp-tl-task-err" }, [
        ui.text(I18n.T("tasks.status.failed"), { size: 12, weight: "semibold", color: "status-danger" }),
        ui.text(task.error, {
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

  return ui.col({ key: `acp-detail-root-${taskId}`, w: "full", h: "full" }, [
    ui.col({ key: "acp-detail-header", w: "full", shrink: false }, [
      ui.row({ w: "full", align: "center", gap: 6, px: 10, py: 8 }, headerChildren),
      metaRow,
      ui.divider(),
    ]),
    ui.col(
      {
        key: `acp-timeline-scroll-${taskId}`,
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        stickBottom: true,
        px: 12,
        py: 12,
        gap: 10,
      },
      bodyChildren,
    ),
  ]);
}
