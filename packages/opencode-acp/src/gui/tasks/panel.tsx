import {
  MenuItem,
  Panel,
  usePlugin,
  type ClosedPanelTab,
  type MountedSession,
  type PanelTab,
  type SessionScreen,
} from "@opencode/plugin/gui";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";

import { isTaskActive, type TaskSummary } from "../../rpc.js";
import type { definition, GuiContext } from "../definition.js";
import {
  ACP_TASKS_TAB_ID,
  formatRelativeTime,
  formatTaskStatus,
  formatTaskTitle,
  type AcpTaskStore,
} from "./task-store.js";
import { TaskTimelineView } from "./timeline-view.js";

function TaskListView(props: { session: () => MountedSession; store: AcpTaskStore }) {
  const ctx = usePlugin<typeof definition>();

  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    onCleanup(() => clearInterval(timer));
  });

  const tasks = () => props.store.allTasks(props.session().key);
  const loading = () => props.store.isLoading(props.session().key);
  const loaded = () => props.store.isLoaded(props.session().key);
  const error = () => props.store.error(props.session().key);
  const connected = () => props.session().server.connected;
  const compatible = () => props.session().server.compatible;

  const statusNotice = () => {
    if (!compatible()) return ctx.t("incompatible");
    if (!connected()) return ctx.t("tasks.offline");
    const err = error();
    if (err === "unavailable") return ctx.t("tasks.unavailable");
    if (err === "loadFailed") return ctx.t("tasks.loadFailed");
    return undefined;
  };

  function openTask(task: TaskSummary): void {
    props.store.selectTask(props.session().key, task.id);
  }

  return (
    <div class="acp-panel-view acp-list-view">
      <header class="acp-panel-header">
        <div class="acp-panel-header-title-group">
          <h2 class="acp-panel-header-title">{ctx.t("panel.newTabEntry")}</h2>
          <Show when={tasks().length > 0}>
            <span class="acp-panel-header-count">{tasks().length}</span>
          </Show>
        </div>
        <ctx.ui.Tooltip value={ctx.t("tasks.refresh")} placement="bottom">
          <ctx.ui.IconButton
            icon="refresh"
            size="small"
            variant="ghost-muted"
            label={ctx.t("tasks.refresh")}
            disabled={!connected() || !compatible()}
            busy={loading()}
            onClick={() => void props.store.refresh(props.session())}
          />
        </ctx.ui.Tooltip>
      </header>

      <div class="acp-task-list-scroll" data-scrollable>
        <Show
          when={tasks().length > 0}
          fallback={
            <div class="acp-task-list-state" role="status">
              <Show
                when={statusNotice()}
                fallback={
                  <Show when={loading() && !loaded()} fallback={<span>{ctx.t("tasks.empty")}</span>}>
                    <ctx.ui.Loader size="small" />
                    <span>{ctx.t("tasks.loading")}</span>
                  </Show>
                }
              >
                {(message: () => string) => (
                  <div class="acp-task-list-error">
                    <span>{message()}</span>
                    <Show when={connected() && compatible()}>
                      <ctx.ui.Button
                        size="small"
                        variant="neutral"
                        onClick={() => void props.store.refresh(props.session())}
                      >
                        {ctx.t("tasks.retry")}
                      </ctx.ui.Button>
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          }
        >
          <Show when={statusNotice()}>
            {(message: () => string) => (
              <div class="acp-task-list-banner" role="alert">
                <span>{message()}</span>
              </div>
            )}
          </Show>
          <div class="acp-task-list" role="list">
            <For each={tasks()}>
              {(task) => {
                const active = () => isTaskActive(task.status);
                const stopping = () => props.store.isStopping(props.session().key, task.id);
                return (
                  <div
                    class="acp-task-row"
                    role="listitem"
                    tabIndex={0}
                    data-status={task.status}
                    onClick={() => openTask(task)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        openTask(task);
                      }
                    }}
                  >
                    <div class="acp-task-row-main">
                      <div class="acp-task-row-top">
                        <span class="acp-task-row-title" dir="auto" title={formatTaskTitle(task, ctx)}>
                          {formatTaskTitle(task, ctx)}
                        </span>
                        <span class="acp-status-badge" data-status={task.status}>
                          {formatTaskStatus(task.status, ctx)}
                        </span>
                      </div>
                      <div class="acp-task-row-meta">
                        <span class="acp-task-row-agent" dir="auto">
                          {task.agentName}
                        </span>
                        <Show when={task.model}>
                          {(model: () => string) => (
                            <>
                              <span class="acp-meta-sep" aria-hidden="true">
                                ·
                              </span>
                              <span class="acp-task-row-model acp-mono" dir="auto">
                                {model()}
                              </span>
                            </>
                          )}
                        </Show>
                        <span class="acp-meta-sep" aria-hidden="true">
                          ·
                        </span>
                        <span class="acp-task-row-time">{formatRelativeTime(task.updatedAt, now(), ctx)}</span>
                      </div>
                      <Show when={task.status === "failed" && task.error}>
                        {(err: () => string) => (
                          <div class="acp-task-row-error" dir="auto" title={err()}>
                            {err()}
                          </div>
                        )}
                      </Show>
                    </div>
                    <Show when={active()}>
                      <div
                        class="acp-task-row-actions"
                        onPointerDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <ctx.ui.Tooltip value={ctx.t("tasks.stop")} placement="left">
                          <ctx.ui.IconButton
                            icon="close"
                            size="small"
                            variant="ghost-muted"
                            label={ctx.t("tasks.stop")}
                            busy={stopping()}
                            onClick={(event) => {
                              event.stopPropagation();
                              void props.store.stopTask(props.session(), task.id);
                            }}
                          />
                        </ctx.ui.Tooltip>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}

function AcpTasksPanelRoot(props: { session: () => MountedSession; store: AcpTaskStore }) {
  const selectedId = () => props.store.selectedTaskId(props.session().key);

  return (
    <Show when={selectedId()} keyed fallback={<TaskListView session={props.session} store={props.store} />}>
      {(taskId: string) => (
        <TaskTimelineView
          session={props.session}
          taskId={taskId}
          store={props.store}
          onBack={() => props.store.clearSelectedTask(props.session().key)}
        />
      )}
    </Show>
  );
}

/**
 * Registers the `session.panel` New Tab launcher entry (order 35, directly below "Open file" at order 30)
 * and the single-tab in-place side `Panel` that switches between the task list and task detail timeline.
 */
export function registerTasksPanel(ctx: GuiContext, store: AcpTaskStore): void {
  const tabCache = new WeakMap<SessionScreen, Map<string, PanelTab>>();

  function getOrCreateTab(screen: SessionScreen): PanelTab {
    let screenTabs = tabCache.get(screen);
    if (!screenTabs) {
      screenTabs = new Map<string, PanelTab>();
      tabCache.set(screen, screenTabs);
    }

    const existing = screenTabs.get(ACP_TASKS_TAB_ID);
    if (existing) return existing;

    const created: PanelTab = {
      id: ACP_TASKS_TAB_ID,
      get title() {
        const current = ctx.sessions.current();
        if (current) {
          const taskId = store.selectedTaskId(current.key);
          if (taskId !== null) {
            const task = store.getTask(current.key, taskId);
            if (task) return formatTaskTitle(task, ctx);
          }
        }
        return ctx.t("panel.newTabEntry");
      },
      label: (state) => {
        const selectedTask = () => {
          const taskId = store.selectedTaskId(state.session.key);
          return taskId !== null ? store.getTask(state.session.key, taskId) : undefined;
        };
        const isRunning = () => {
          const task = selectedTask();
          if (task !== undefined) return isTaskActive(task.status);
          return store.runningTasks(state.session.key).length > 0;
        };
        const isWaiting = () => {
          const task = selectedTask();
          if (task !== undefined) return task.status === "waiting_permission";
          return store.runningTasks(state.session.key).some((item) => item.status === "waiting_permission");
        };

        return (
          <div class="acp-panel-tab-label">
            <ctx.ui.Icon
              name={isRunning() ? ctx.icons["acp-running"] : "task"}
              size="small"
              class={isWaiting() ? "acp-panel-tab-icon acp-panel-tab-icon-warning" : "acp-panel-tab-icon"}
            />
            <span class="acp-panel-tab-title" dir="auto">
              {selectedTask() ? formatTaskTitle(selectedTask()!, ctx) : ctx.t("panel.newTabEntry")}
            </span>
          </div>
        );
      },
      fallback: true,
    };

    screenTabs.set(ACP_TASKS_TAB_ID, created);
    return created;
  }

  // `order: 35` places "ACP tasks" directly beneath official "Open file" (`order: 30`).
  // Omit `opened` so the entry always stays available in the New Tab launcher and `+` menu.
  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current();
    if (!session) return undefined;

    const total = store.allTasks(session.key).length;
    const running = store.runningTasks(session.key).length;
    const description =
      running > 0
        ? ctx.plural("panel.runningBadge", running)
        : total > 0
          ? ctx.plural("panel.taskCount", total)
          : undefined;

    return {
      menu: "session.panel",
      id: ACP_TASKS_TAB_ID,
      title: ctx.t("panel.newTabEntry"),
      icon: "task",
      description,
      order: 35,
      run() {
        const current = ctx.sessions.current();
        if (current) store.openTaskList(current);
      },
    };
  });

  ctx.add(Panel, {
    id: "acp",
    region: "side",
    mobile: {
      get title() {
        return ctx.t("panel.newTabEntry");
      },
      order: 40,
      kind: "menu",
      icon: "task",
    },
    list(input) {
      if (!input.open.includes(ACP_TASKS_TAB_ID)) return [];
      return [getOrCreateTab(input.screen)];
    },
    render(props) {
      return <AcpTasksPanelRoot session={() => props.session} store={store} />;
    },
    close(input) {
      tabCache.get(input.screen)?.delete(input.tab.id);
      store.clearSelectedTask(input.session.key);
    },
    closed(): ClosedPanelTab {
      return {
        title: ctx.t("panel.newTabEntry"),
        icon: "task",
      };
    },
  });
}
