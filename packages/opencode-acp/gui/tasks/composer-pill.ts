import ui from "@opencode/ui";

import type { AcpState } from "../store/acp-state";
import { formatTaskElapsed, formatTaskStatus, formatTaskTitle } from "./format";

export function registerComposerPill(ctx: WindowContext, state: AcpState): void {
  const I18n = ctx.GetService("I18n");
  const Popover = ctx.GetService("Popover");
  const Theme = ctx.GetService("Theme");
  const clock = ctx.CreateSignal<[]>();
  let timer: TaskHandle | undefined;

  ctx.Disposing.Connect(() => timer?.cancel());

  ctx.AddComposerPill({
    id: "acp-tasks",
    order: 20,
    show: (props) => {
      const target = state.resolveSession(props.sessionId, props.directory);
      if (target === null) return null;
      const running = state.runningTasks(target.key);
      if (running.length === 0) return null;

      const hasWaiting = running.some((task) => task.status === "waiting_permission");
      return {
        icon: "brain",
        tone: hasWaiting ? "warning" : undefined,
        label: I18n.T("pill.runningCount", { count: running.length }),
        title: I18n.T("pill.title"),
      };
    },
    renderMenu: (view, props) => {
      const target = state.resolveSession(props.sessionId, props.directory);
      if (target === null) return null;

      // Only a rendered pill menu re-arms the clock; the capsule itself has no elapsed time.
      if (timer === undefined) {
        timer = task.delay(1, () => {
          timer = undefined;
          if (!task.signal.aborted) clock.Fire();
        });
      }
      const memoKey = `${state.tasksVersion()}|${clock.Version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}|${target.key}|${target.directory}`;
      return view.Memo(`acp-pill-menu-${props.sessionId}`, memoKey, () => {
        const running = state.runningTasks(target.key);
        const now = Date.now();
        const rows: UiNode[] = running.map((taskItem) => {
          const stopping = state.isStopping(target.key, taskItem.id);
          const title = formatTaskTitle(taskItem, I18n);
          const isWaiting = taskItem.status === "waiting_permission";

          return ui.row(
            {
              key: `acp-pill-row-${taskItem.id}`,
              w: "full",
              px: 8,
              py: 6,
              radius: 6,
              gap: 8,
              align: "center",
              hover: "surface-hover",
              cursor: "pointer",
              role: "button",
              label: title,
              opacity: stopping ? 0.6 : 1,
              onPress: view.Handler(() => {
                Popover.Close();
                state.openTask(target.sessionId, taskItem.id);
              }),
            },
            [
              ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                ui.text(title, {
                  size: 13,
                  weight: "medium",
                  color: "text-strong",
                  truncate: true,
                  dir: "auto",
                  help: title,
                }),
                isWaiting
                  ? ui.text(formatTaskStatus(taskItem.status, I18n), {
                      size: 11,
                      color: "status-warning",
                      noWrap: true,
                    })
                  : null,
              ]),
              ui.row({ gap: 4, align: "center", shrink: false }, [
                ui.text(formatTaskElapsed(taskItem.startedAt ?? taskItem.createdAt, now, I18n), {
                  size: 11,
                  mono: true,
                  tabular: true,
                  color: "text-muted",
                  noWrap: true,
                  dir: "ltr",
                }),
                ui.iconButton({
                  key: `acp-pill-stop-${taskItem.id}`,
                  icon: "close",
                  size: "small",
                  variant: "ghost-muted",
                  label: I18n.T("tasks.stop"),
                  help: I18n.T("tasks.stop"),
                  disabled: stopping,
                  onPress: view.Handler(() => {
                    void state.stopTask(target, taskItem.id);
                  }),
                }),
              ]),
            ],
          );
        });

        return ui.col(
          {
            key: "acp-pill-list",
            w: "full",
            maxH: 320,
            scrollY: true,
            pad: 4,
            gap: 2,
          },
          rows,
        );
      });
    },
  });
}
