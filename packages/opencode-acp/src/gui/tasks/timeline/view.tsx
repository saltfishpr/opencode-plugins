import { usePlugin, type MountedSession } from "@opencode/plugin/gui";
import { createMemo, createRenderEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";

import { isTaskActive, type TaskSummary, type TimelineItemDto, type UsageSummary } from "../../../rpc.js";
import type { definition } from "../../definition.js";
import {
  createTaskTimelineController,
  formatTaskStatus,
  formatTaskTitle,
  formatTaskUsage,
  type AcpTaskStore,
} from "../task-store.js";
import { TimelineItemView } from "./items.js";

const BOTTOM_THRESHOLD_PX = 24;
const HISTORY_ANCHOR_SETTLE_MS = 400;

interface ScrollableElement {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

interface ResizeObserverInstance {
  observe(target: object): void;
  disconnect(): void;
}

interface BrowserWindowGlobals {
  readonly requestAnimationFrame?: (callback: () => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  readonly ResizeObserver?: new (callback: () => void) => ResizeObserverInstance;
}

const browserGlobals = globalThis as unknown as BrowserWindowGlobals;

export function TaskTimelineView(props: {
  session: () => MountedSession;
  taskId: string;
  store: AcpTaskStore;
  onBack: () => void;
}) {
  const ctx = usePlugin<typeof definition>();

  const usageTooltip = (usage: UsageSummary): string => {
    const used = usage.used.toLocaleString();
    const parts = [
      usage.size > 0
        ? ctx.t("tasks.usage.tooltip", { used, size: usage.size.toLocaleString() })
        : ctx.t("tasks.usage.tooltipNoSize", { used }),
    ];
    if (usage.cost !== null) {
      parts.push(ctx.t("tasks.usage.cost", { amount: usage.cost.amount, currency: usage.cost.currency }));
    }
    return parts.join(" · ");
  };

  let scrollEl: ScrollableElement | undefined;
  let contentEl: ScrollableElement | undefined;

  const [pinnedToBottom, setPinnedToBottom] = createSignal(true);
  const [hasOverflow, setHasOverflow] = createSignal(false);

  let adjustingScroll = false;
  let clearAdjustFrame: number | undefined;
  let anchorPrevBottom: number | null = null;
  let anchorTimer: ReturnType<typeof setTimeout> | undefined;

  function clearAnchor(): void {
    anchorPrevBottom = null;
    if (anchorTimer !== undefined) {
      clearTimeout(anchorTimer);
      anchorTimer = undefined;
    }
  }

  function applyScrollTop(el: ScrollableElement, nextTop: number): void {
    adjustingScroll = true;
    el.scrollTop = nextTop;
    if (clearAdjustFrame !== undefined) {
      browserGlobals.cancelAnimationFrame?.(clearAdjustFrame);
    }
    if (browserGlobals.requestAnimationFrame) {
      clearAdjustFrame = browserGlobals.requestAnimationFrame(() => {
        clearAdjustFrame = undefined;
        adjustingScroll = false;
      });
    } else {
      queueMicrotask(() => {
        adjustingScroll = false;
      });
    }
  }

  function updateOverflow(): void {
    if (!scrollEl) return;
    setHasOverflow(scrollEl.scrollHeight > scrollEl.clientHeight + 8);
  }

  function isAtBottom(el: ScrollableElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX;
  }

  function handleScroll(): void {
    if (!scrollEl || adjustingScroll) return;
    clearAnchor();
    updateOverflow();
    setPinnedToBottom(isAtBottom(scrollEl));
  }

  function scrollToBottom(): void {
    clearAnchor();
    setPinnedToBottom(true);
    if (!scrollEl) return;
    applyScrollTop(scrollEl, scrollEl.scrollHeight);
  }

  const controller = createTaskTimelineController(props.session, () => props.taskId, props.store, {
    onBeforeHistoryMerge() {
      const el = scrollEl;
      if (!el) return;

      if (pinnedToBottom()) {
        return () => {
          if (!scrollEl) return;
          updateOverflow();
          applyScrollTop(scrollEl, scrollEl.scrollHeight);
        };
      }

      const prevBottom = el.scrollHeight - el.scrollTop;
      clearAnchor();
      anchorPrevBottom = prevBottom;
      anchorTimer = setTimeout(() => {
        anchorPrevBottom = null;
        anchorTimer = undefined;
      }, HISTORY_ANCHOR_SETTLE_MS);

      return () => {
        if (!scrollEl) return;
        updateOverflow();
        applyScrollTop(scrollEl, Math.max(0, scrollEl.scrollHeight - prevBottom));
      };
    },
  });

  // Reconcile items by `seq` so streaming text deltas and tool updates never remount rows or reset expanded state.
  const [items, setItems] = createStore<TimelineItemDto[]>([]);
  createRenderEffect(() => {
    setItems(reconcile([...controller.timeline().items], { key: "seq" }));
  });

  onMount(() => {
    const ResizeObserverCtor = browserGlobals.ResizeObserver;
    const observer = ResizeObserverCtor
      ? new ResizeObserverCtor(() => {
          const el = scrollEl;
          if (!el) return;
          updateOverflow();
          if (pinnedToBottom()) {
            applyScrollTop(el, el.scrollHeight);
          } else if (anchorPrevBottom !== null) {
            applyScrollTop(el, Math.max(0, el.scrollHeight - anchorPrevBottom));
          }
        })
      : undefined;

    if (observer && contentEl) observer.observe(contentEl);
    if (observer && scrollEl) observer.observe(scrollEl);

    onCleanup(() => {
      observer?.disconnect();
      clearAnchor();
      if (clearAdjustFrame !== undefined) {
        browserGlobals.cancelAnimationFrame?.(clearAdjustFrame);
      }
    });
  });

  const task = () => controller.task();
  const active = () => {
    const current = task();
    return current !== undefined && isTaskActive(current.status);
  };
  const stopping = () => props.store.isStopping(props.session().key, props.taskId);

  const historyErrorMessage = createMemo(() => {
    if (!props.session().server.connected) return ctx.t("tasks.offline");
    if (!props.session().server.compatible) return ctx.t("incompatible");
    if (controller.notFound()) return ctx.t("timeline.notFound");
    return controller.historyError() || ctx.t("timeline.historyError");
  });

  const canRetryHistory = () =>
    props.session().server.connected && props.session().server.compatible && !controller.notFound();

  return (
    <div class="acp-panel-view acp-detail-view">
      <header class="acp-detail-header">
        <div class="acp-detail-header-row">
          <ctx.ui.Tooltip value={ctx.t("tasks.backToList")} placement="bottom">
            <ctx.ui.IconButton
              icon="arrow-left"
              size="small"
              variant="ghost-muted"
              label={ctx.t("tasks.backToList")}
              onClick={props.onBack}
            />
          </ctx.ui.Tooltip>
          <h2
            class="acp-detail-title"
            dir="auto"
            title={task() ? formatTaskTitle(task()!, ctx) : ctx.t("tasks.untitled")}
          >
            {task() ? formatTaskTitle(task()!, ctx) : ctx.t("tasks.untitled")}
          </h2>
          <Show when={task()}>
            {(current: () => TaskSummary) => (
              <span class="acp-status-badge" data-status={current().status}>
                {formatTaskStatus(current().status, ctx)}
              </span>
            )}
          </Show>
          <Show when={active()}>
            <ctx.ui.Tooltip value={ctx.t("tasks.stop")} placement="bottom">
              <ctx.ui.IconButton
                icon="close"
                size="small"
                variant="ghost-muted"
                label={ctx.t("tasks.stop")}
                busy={stopping()}
                onClick={() => void props.store.stopTask(props.session(), props.taskId)}
              />
            </ctx.ui.Tooltip>
          </Show>
        </div>

        <Show when={task()}>
          {(current: () => TaskSummary) => (
            <div class="acp-detail-meta">
              <span class="acp-detail-meta-item" dir="auto">
                {current().agentName}
              </span>
              <Show when={current().model}>
                {(model: () => string) => (
                  <>
                    <span class="acp-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span class="acp-detail-meta-item acp-mono" dir="auto">
                      {model()}
                    </span>
                  </>
                )}
              </Show>
              <Show when={current().thinkingLevel}>
                {(level: () => string) => (
                  <>
                    <span class="acp-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span class="acp-detail-meta-item" dir="auto">
                      {level()}
                    </span>
                  </>
                )}
              </Show>
              <Show when={current().pendingPermissions > 0}>
                <>
                  <span class="acp-meta-sep" aria-hidden="true">
                    ·
                  </span>
                  <span class="acp-detail-meta-warning">
                    {ctx.plural("tasks.waitingPermissions", current().pendingPermissions)}
                  </span>
                </>
              </Show>
              <Show when={current().usage}>
                {(usage: () => UsageSummary) => (
                  <span class="acp-detail-meta-usage">
                    <ctx.ui.Tooltip value={usageTooltip(usage())} placement="bottom">
                      <span class="acp-detail-meta-usage-value" dir="auto">
                        {formatTaskUsage(usage())}
                      </span>
                    </ctx.ui.Tooltip>
                  </span>
                )}
              </Show>
            </div>
          )}
        </Show>
      </header>

      <div class="acp-timeline-body">
        <div
          ref={(el: unknown) => {
            scrollEl = el as ScrollableElement;
          }}
          class="acp-timeline-scroll"
          data-scrollable
          onScroll={handleScroll}
          onWheel={() => clearAnchor()}
          onTouchStart={() => clearAnchor()}
        >
          <div
            ref={(el: unknown) => {
              contentEl = el as ScrollableElement;
            }}
            class="acp-timeline-content"
          >
            <Show when={controller.historyState() === "loading"}>
              <div class="acp-timeline-history-banner" role="status">
                <ctx.ui.Loader size="small" />
                <span>{ctx.t("timeline.loadingHistory")}</span>
              </div>
            </Show>

            <Show when={controller.historyState() === "error"}>
              <div class="acp-timeline-history-error" role="alert">
                <ctx.ui.Icon name="circle-exclamation" size="small" class="acp-timeline-history-error-icon" />
                <span class="acp-timeline-history-error-text" dir="auto">
                  {historyErrorMessage()}
                </span>
                <Show when={canRetryHistory()}>
                  <ctx.ui.Button size="small" variant="ghost" onClick={controller.retry}>
                    {ctx.t("tasks.retry")}
                  </ctx.ui.Button>
                </Show>
              </div>
            </Show>

            <For each={items}>
              {(item) => <TimelineItemView item={item} agentId={task()?.agentId} session={props.session} />}
            </For>

            <Show when={items.length === 0 && controller.historyState() !== "loading"}>
              <div class="acp-timeline-empty" role="status">
                <Show when={active()} fallback={<span>{ctx.t("timeline.empty")}</span>}>
                  <ctx.ui.Loader size="small" />
                  <span>{ctx.t("timeline.waitingOutput")}</span>
                </Show>
              </div>
            </Show>

            <Show when={task()?.status === "failed" && task()?.error}>
              {(err: () => string) => (
                <div class="acp-tl-error-card" role="alert">
                  <div class="acp-tl-error-card-title">{ctx.t("tasks.status.failed")}</div>
                  <pre class="acp-tl-error-card-body" dir="auto">
                    {err()}
                  </pre>
                </div>
              )}
            </Show>
          </div>
        </div>

        <Show when={!pinnedToBottom() && hasOverflow()}>
          <div class="acp-timeline-scroll-bottom">
            <ctx.ui.Tooltip value={ctx.t("timeline.scrollToBottom")} placement="left">
              <ctx.ui.IconButton
                icon="arrow-down-to-line"
                size="small"
                variant="neutral"
                label={ctx.t("timeline.scrollToBottom")}
                onClick={scrollToBottom}
              />
            </ctx.ui.Tooltip>
          </div>
        </Show>
      </div>
    </div>
  );
}
