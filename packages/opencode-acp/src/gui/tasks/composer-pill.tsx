import { ComposerPill, usePlugin, type ComposerPillMenuProps } from "@opencode/plugin/gui";
import { For, createEffect } from "solid-js";
import type { TaskSummary } from "../../rpc.js";
import type { definition, GuiContext } from "../definition.js";
import { formatTaskStatus, formatTaskTitle, type AcpTaskStore } from "./task-store.js";

function RunningTasksPopover(props: { input: ComposerPillMenuProps; store: AcpTaskStore }) {
  const ctx = usePlugin<typeof definition>();
  const running = () => props.store.runningTasks(props.input.session.key);

  createEffect(() => {
    if (running().length === 0) {
      props.input.close();
    }
  });

  function openTask(task: TaskSummary): void {
    props.input.close();
    props.store.openTask(props.input.session, task.id);
  }

  return (
    <div class="acp-pill-list" role="menu" aria-label={ctx.t("pill.title")} data-scrollable>
      <For each={running()}>
        {(task) => (
          <div
            class="acp-pill-row"
            role="menuitem"
            tabIndex={0}
            onClick={() => openTask(task)}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openTask(task);
              }
            }}
          >
            <span class="acp-pill-row-title" dir="auto" title={formatTaskTitle(task, ctx)}>
              {formatTaskTitle(task, ctx)}
            </span>
            <span class="acp-pill-row-status" data-status={task.status}>
              {formatTaskStatus(task.status, ctx)}
            </span>
            <span
              class="acp-pill-row-stop"
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={(event) => event.stopPropagation()}
            >
              <ctx.ui.IconButton
                icon="stop"
                size="small"
                variant="ghost-muted"
                label={ctx.t("tasks.stop")}
                busy={props.store.isStopping(props.input.session.key, task.id)}
                onClick={(event) => {
                  event.stopPropagation();
                  void props.store.stopTask(props.input.session, task.id);
                }}
              />
            </span>
          </div>
        )}
      </For>
    </div>
  );
}

/**
 * Registers the composer pill above the session input.
 * Automatically hides when the current session has no running or waiting-permission ACP tasks.
 */
export function registerComposerPill(ctx: GuiContext, store: AcpTaskStore): void {
  ctx.add(ComposerPill, {
    id: "acp-tasks",
    show(input) {
      const running = store.runningTasks(input.session.key);
      if (running.length === 0) return undefined;
      const hasWaiting = running.some((task) => task.status === "waiting_permission");
      return {
        icon: ctx.icons["acp-running"],
        tone: hasWaiting ? "warning" : undefined,
        label: ctx.plural("pill.runningCount", running.length),
        title: ctx.t("pill.title"),
      };
    },
    menu(input) {
      return <RunningTasksPopover input={input} store={store} />;
    },
  });
}
