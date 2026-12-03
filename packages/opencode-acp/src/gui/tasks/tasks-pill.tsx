import type { ComposerPill, ComposerPillMenuProps, ComposerPillView } from "@opencode/plugin/gui";
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { TaskStatus, TaskSummaryView } from "../../rpc.js";
import type { GuiContext } from "../definition.js";
import type { TasksStore } from "./store.js";

export function createTasksPill(ctx: GuiContext, store: TasksStore): ComposerPill {
  return {
    id: "tasks",
    order: 10,
    show(input): ComposerPillView | undefined {
      const tasks = store.tasksOf(input.session);
      if (tasks.length === 0) return undefined;

      const active = tasks.filter((task) => isActive(task.status));
      const needsAction = active.some((task) => task.status === "requires_action");
      const hasFailed = active.length === 0 && tasks.some((task) => task.status === "failed");

      const label =
        active.length > 0
          ? ctx.plural("tasks.pill.running", active.length)
          : ctx.plural("tasks.pill.total", tasks.length);

      return {
        label,
        icon: "task",
        tone: needsAction ? "warning" : hasFailed ? "danger" : undefined,
      };
    },
    menu(input: ComposerPillMenuProps) {
      return <TasksPillMenu ctx={ctx} store={store} input={input} />;
    },
  };
}

function TasksPillMenu(props: { ctx: GuiContext; store: TasksStore; input: ComposerPillMenuProps }) {
  const ctx = props.ctx;
  const [now, setNow] = createSignal(Date.now());
  const [stopping, setStopping] = createSignal<Record<string, boolean>>({});

  const tasks = createMemo(() => {
    const list = [...props.store.tasksOf(props.input.session)];
    list.sort((a, b) => {
      const aActive = isActive(a.status) ? 0 : 1;
      const bActive = isActive(b.status) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return b.startedAt - a.startedAt;
    });
    return list;
  });

  createEffect(() => {
    if (!tasks().some((task) => isActive(task.status))) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    onCleanup(() => clearInterval(timer));
  });

  const stop = async (task: TaskSummaryView) => {
    if (stopping()[task.id]) return;
    setStopping((current) => ({ ...current, [task.id]: true }));
    try {
      await props.store.cancelTask(props.input.session, task.id);
    } finally {
      setStopping((current) => {
        const next = { ...current };
        delete next[task.id];
        return next;
      });
    }
  };

  return (
    <div class="acp-pill acp-tasks-pill">
      <Show when={tasks().length > 0} fallback={<p class="acp-pill-message">{ctx.t("tasks.empty")}</p>}>
        <div class="acp-tasks-list" role="menu" aria-label={ctx.t("tasks.title")}>
          <For each={tasks()}>
            {(task) => {
              const active = () => isActive(task.status);
              const elapsed = () => formatElapsed((task.completedAt ?? now()) - task.startedAt);
              return (
                <div
                  class="acp-task-row"
                  role="menuitem"
                  tabIndex={0}
                  onClick={() => {
                    props.store.openTask(props.input.session, task.id);
                    props.input.close();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      props.store.openTask(props.input.session, task.id);
                      props.input.close();
                    } else if ((event.key === "Delete" || event.key === "Backspace") && active()) {
                      event.preventDefault();
                      void stop(task);
                    }
                  }}
                >
                  <span class={`acp-task-icon acp-task-status-${task.status}`}>
                    <TaskStatusIcon ctx={ctx} status={task.status} />
                  </span>
                  <span class="acp-task-agent" dir="auto">
                    {task.agentName}
                  </span>
                  <span class="acp-task-desc" dir="auto">
                    {task.description}
                  </span>
                  <span class="acp-task-end">
                    <span class="acp-task-elapsed">{elapsed()}</span>
                    <Show when={active()}>
                      <ctx.ui.IconButton
                        icon={stopping()[task.id] ? "outline-dots" : "close"}
                        size="small"
                        variant="ghost-muted"
                        label={ctx.t("tasks.stop")}
                        disabled={stopping()[task.id] === true}
                        onClick={(event) => {
                          event.stopPropagation();
                          void stop(task);
                        }}
                      />
                    </Show>
                  </span>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function TaskStatusIcon(props: { ctx: GuiContext; status: TaskStatus }) {
  return (
    <Switch fallback={<props.ctx.ui.Icon name="circle-check" size="small" />}>
      <Match when={props.status === "running"}>
        <props.ctx.ui.Loader size="small" />
      </Match>
      <Match when={props.status === "requires_action"}>
        <props.ctx.ui.Icon name="circle-exclamation" size="small" />
      </Match>
      <Match when={props.status === "completed"}>
        <props.ctx.ui.Icon name="check" size="small" />
      </Match>
      <Match when={props.status === "failed" || props.status === "cancelled"}>
        <props.ctx.ui.Icon name="close" size="small" />
      </Match>
    </Switch>
  );
}

export function isActive(status: TaskStatus): boolean {
  return status === "running" || status === "requires_action";
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1_000));
  const pad = (value: number) => String(value).padStart(2, "0");
  if (total < 60) return `${total}s`;
  if (total < 3_600) return `${Math.floor(total / 60)}m ${pad(total % 60)}s`;
  return `${Math.floor(total / 3_600)}h ${pad(Math.floor(total / 60) % 60)}m`;
}
