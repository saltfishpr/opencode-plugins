import ui from "@opencode/ui";

import type { TaskSummary } from "../../src/rpc";
import { ACP_PANEL_ID, isTaskActive, type AcpState, type SessionTarget } from "../store/acp-state";
import {
  formatRelativeTime,
  formatTaskTitle,
  META_MONO,
  META_TEXT,
  renderStatusBadge,
  type TimelineRenderServices,
} from "./format";
import { renderTaskTimeline } from "./timeline";

function renderTaskList(I18n: I18nService, view: View, target: SessionTarget, state: AcpState): UiNode {
  const tasks = state.allTasks(target.key);
  const loading = state.isLoading(target.key);
  const loaded = state.isLoaded(target.key);
  const error = state.error(target.key);
  const srvStatus = state.serverStatus(target.serverId);

  let statusNotice: string | undefined;
  if (!srvStatus.compatible) statusNotice = I18n.T("incompatible");
  else if (!srvStatus.connected) statusNotice = I18n.T("tasks.offline");
  else if (error === "unavailable") statusNotice = I18n.T("tasks.unavailable");
  else if (error === "loadFailed") statusNotice = I18n.T("tasks.loadFailed");

  const now = Date.now();

  const header = ui.col({ key: "acp-list-header", w: "full", shrink: false }, [
    ui.row({ w: "full", align: "center", justify: "between", px: 12, py: 8, gap: 8 }, [
      ui.row({ gap: 6, align: "center", minW: 0, shrink: true }, [
        ui.text(I18n.T("panel.newTabEntry"), { size: 13, weight: "semibold", color: "text-strong" }),
        tasks.length > 0 ? ui.badge({ text: String(tasks.length) }) : null,
      ]),
      ui.iconButton({
        key: "acp-list-refresh",
        icon: "refresh",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("tasks.refresh"),
        help: I18n.T("tasks.refresh"),
        disabled: !srvStatus.connected || !srvStatus.compatible || loading,
        onPress: view.Handler(() => {
          void state.refresh(target);
        }),
      }),
    ]),
    ui.divider(),
  ]);

  let body: UiNode;
  if (tasks.length === 0) {
    const emptyChildren: UiNode[] = [];
    if (statusNotice !== undefined) {
      emptyChildren.push(
        ui.text(statusNotice, { size: 13, color: "text-muted", wrap: true, textAlign: "center", role: "alert" }),
      );
      if (srvStatus.connected && srvStatus.compatible) {
        emptyChildren.push(
          ui.button({
            key: "acp-list-retry",
            text: I18n.T("tasks.retry"),
            size: "small",
            variant: "neutral",
            onPress: view.Handler(() => {
              void state.refresh(target);
            }),
          }),
        );
      }
    } else if (loading && !loaded) {
      emptyChildren.push(
        ui.row({ gap: 8, align: "center" }, [
          ui.loader({ size: 14 }),
          ui.text(I18n.T("tasks.loading"), { size: 13, color: "text-muted" }),
        ]),
      );
    } else {
      emptyChildren.push(ui.text(I18n.T("tasks.empty"), { size: 13, color: "text-muted", textAlign: "center" }));
    }

    body = ui.col(
      { key: "acp-list-empty", w: "full", grow: 1, minH: 0, center: true, pad: 24, gap: 10 },
      emptyChildren,
    );
  } else {
    const listChildren: UiNode[] = [];
    if (statusNotice !== undefined) {
      listChildren.push(
        ui.frame(
          {
            key: "acp-list-banner",
            direction: "row",
            w: "full",
            px: 10,
            py: 8,
            radius: 6,
            fill: "status-warning-bg",
            border: "status-warning",
            borderWidth: 1,
          },
          [ui.text(statusNotice, { size: 12, color: "status-warning", wrap: true, role: "alert" })],
        ),
      );
    }

    for (const taskItem of tasks) {
      const active = isTaskActive(taskItem.status);
      const stopping = state.isStopping(target.key, taskItem.id);
      const title = formatTaskTitle(taskItem, I18n);

      const metaItems: UiNode[] = [ui.text(taskItem.agentName, META_TEXT, { dir: "auto" })];
      if (taskItem.model) {
        metaItems.push(ui.text("·", META_TEXT));
        metaItems.push(ui.text(taskItem.model, META_MONO, { dir: "auto" }));
      }
      metaItems.push(ui.text("·", META_TEXT));
      metaItems.push(ui.text(formatRelativeTime(taskItem.updatedAt, now, I18n), META_TEXT, { noWrap: true }));

      const mainColChildren: UiNode[] = [
        ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
          ui.text(title, {
            size: 13,
            weight: "medium",
            color: "text-strong",
            truncate: true,
            grow: 1,
            shrink: true,
            minW: 0,
            dir: "auto",
            help: title,
          }),
          renderStatusBadge(taskItem.status, I18n),
        ]),
        ui.row({ w: "full", align: "center", gap: 5 }, metaItems),
      ];

      if (taskItem.status === "failed" && taskItem.error) {
        mainColChildren.push(
          ui.text(taskItem.error, {
            size: 11,
            color: "status-danger",
            truncate: true,
            role: "alert",
            dir: "auto",
            help: taskItem.error,
          }),
        );
      }

      listChildren.push(
        ui.frame(
          {
            key: `acp-task-row-${taskItem.id}`,
            direction: "row",
            w: "full",
            px: 10,
            py: 9,
            radius: 8,
            gap: 8,
            align: "center",
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
            hover: "surface-hover",
            cursor: "pointer",
            role: "button",
            label: title,
            onPress: view.Handler(() => {
              state.selectTask(target.key, taskItem.id);
            }),
          },
          [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, mainColChildren),
            active
              ? ui.iconButton({
                  key: `acp-task-stop-${taskItem.id}`,
                  icon: "close",
                  size: "small",
                  variant: "ghost-muted",
                  label: I18n.T("tasks.stop"),
                  help: I18n.T("tasks.stop"),
                  disabled: stopping,
                  onPress: view.Handler(() => {
                    void state.stopTask(target, taskItem.id);
                  }),
                })
              : null,
          ],
        ),
      );
    }

    body = ui.col(
      {
        key: "acp-list-scroll",
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        px: 10,
        py: 10,
        gap: 8,
      },
      listChildren,
    );
  }

  return ui.col({ key: "acp-list-view", w: "full", h: "full" }, [header, body]);
}

export function registerTasksPanel(ctx: WindowContext, state: AcpState): void {
  const I18n = ctx.GetService("I18n");
  const Layout = ctx.GetService("Layout");
  const Sessions = ctx.GetService("Sessions");
  const System = ctx.GetService("System");
  const Theme = ctx.GetService("Theme");
  let copiedKey: string | null = null;
  let copiedSeq: number | null = null;
  let copyTimer: TaskHandle | undefined;

  function clearCopyState(): void {
    copyTimer?.cancel();
    copyTimer = undefined;
    copiedKey = null;
    copiedSeq = null;
  }

  const timelineServices: TimelineRenderServices = {
    I18n,
    Images: ctx.GetService("Images"),
    Links: ctx.GetService("Links"),
    isCopied: (key) => copiedKey === key,
    copyText: (seq, key, text) => {
      if (task.signal.aborted) return;
      System.CopyText(text);
      const prevSeq = copiedSeq;
      copyTimer?.cancel();
      copiedKey = key;
      copiedSeq = seq;
      if (prevSeq !== null && prevSeq !== seq) state.bumpItem(prevSeq);
      state.bumpItem(seq);
      copyTimer = task.delay(2, () => {
        copyTimer = undefined;
        if (task.signal.aborted || copiedKey !== key) return;
        copiedKey = null;
        copiedSeq = null;
        state.bumpItem(seq);
      });
    },
  };
  const listClock = ctx.CreateSignal<[]>();
  let refreshTimer: TaskHandle | undefined;

  function selectedTaskForSession(sessionId: string): TaskSummary | undefined {
    const target = state.resolveSession(sessionId);
    if (target === null) return undefined;
    const taskId = state.selectedTaskId(target.key);
    return taskId !== null ? state.getTask(target.key, taskId) : undefined;
  }

  function registerContributions(): void {
    // `order: 35` places "ACP tasks" directly beneath official "Open file" (`order: 30`).
    ctx.AddMenuItem({
      menu: "session.panel",
      id: "tasks",
      title: I18n.T("panel.newTabEntry"),
      icon: "task",
      order: 35,
      when: (sid) => sid !== "",
      detail: (sid) => {
        const target = state.resolveSession(sid);
        if (target === null) return null;
        const running = state.runningTasks(target.key).length;
        if (running > 0) return I18n.T("panel.runningBadge", { count: running });
        const total = state.allTasks(target.key).length;
        if (total > 0) return I18n.T("panel.taskCount", { count: total });
        return null;
      },
      run: (sid) => {
        const targetId = sid && sid !== "" ? sid : Sessions.Routed()?.id;
        if (targetId) state.openTaskList(targetId);
      },
    });

    ctx.AddPanel({
      id: ACP_PANEL_ID,
      pane: "side",
      title: I18n.T("panel.newTabEntry"),
      icon: "task",
      launcher: false,
      fallback: true,
      closed: {
        title: I18n.T("panel.newTabEntry"),
        icon: "task",
      },
      mobile: {
        title: I18n.T("panel.newTabEntry"),
        order: 45,
        kind: "menu",
        icon: "task",
      },
      tabTitle: (sid) => {
        const selected = selectedTaskForSession(sid);
        return selected !== undefined ? formatTaskTitle(selected, I18n) : I18n.T("panel.newTabEntry");
      },
      label: (view, props) => {
        const memoKey = `${state.tasksVersion()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}|${props.sessionId}`;
        return view.Memo(`acp-tab-label-${props.sessionId}`, memoKey, () => {
          const target = state.resolveSession(props.sessionId);
          const selectedId = target !== null ? state.selectedTaskId(target.key) : null;
          const selected = target !== null && selectedId !== null ? state.getTask(target.key, selectedId) : undefined;
          const running = target !== null ? state.runningTasks(target.key) : [];
          const isRunning = selected !== undefined ? isTaskActive(selected.status) : running.length > 0;
          const isWaiting =
            selected !== undefined
              ? selected.status === "waiting_permission"
              : running.some((item) => item.status === "waiting_permission");

          const title = selected !== undefined ? formatTaskTitle(selected, I18n) : I18n.T("panel.newTabEntry");
          const tabIcon = isWaiting
            ? ui.icon("circle-exclamation", { size: 16, color: "status-warning" })
            : isRunning
              ? ui.loader({ size: 16 })
              : ui.icon("task", { size: 16, color: "icon-base" });
          return ui.row({ key: "acp-tab-label-row", gap: 6, align: "center", minW: 0 }, [
            tabIcon,
            ui.text(title, { size: 13, color: "text-base", truncate: true, shrink: true, dir: "auto" }),
          ]);
        });
      },
      render: (view, props) => {
        if (!props.active) return null;
        const target = state.resolveSession(props.sessionId, props.directory);
        if (target === null) {
          return ui.col({ w: "full", h: "full", center: true, pad: 24 }, [
            ui.text(I18n.T("tasks.empty"), { size: 13, color: "text-muted" }),
          ]);
        }

        const visible = () =>
          props.placement === "mobile" || Layout.PanelState(ACP_PANEL_ID, props.sessionId) === "visible";
        if (state.needsSessionLoad(target)) {
          task.defer(() => {
            if (!task.signal.aborted && visible()) state.ensureSessionLoaded(target);
          });
        }

        const selectedTaskId = state.selectedTaskId(target.key);
        const appearanceVersion = `${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`;
        const listVersion = `${state.tasksVersion()}|${appearanceVersion}|${target.key}|${target.directory}`;
        if (selectedTaskId !== null) {
          const memoKey = `detail|${listVersion}|${state.timelineVersion()}|${selectedTaskId}|${state.resources.allImageState()}|${state.resources.diffVersions()}|${props.height}`;
          return view.Memo(`acp-panel-${props.sessionId}`, memoKey, () =>
            renderTaskTimeline(
              { ...timelineServices, view, state, target },
              selectedTaskId,
              appearanceVersion,
              props.height,
            ),
          );
        }

        if (refreshTimer === undefined && state.allTasks(target.key).length > 0 && visible()) {
          refreshTimer = task.delay(30, () => {
            refreshTimer = undefined;
            if (!task.signal.aborted) listClock.Fire();
          });
        }
        const memoKey = `list|${listVersion}|${listClock.Version()}`;
        return view.Memo(`acp-panel-${props.sessionId}`, memoKey, () => renderTaskList(I18n, view, target, state));
      },
      onClose: (props) => {
        clearCopyState();
        const target = state.resolveSession(props.sessionId, props.directory);
        if (target !== null) state.clearSelectedTask(target.key);
        else state.teardownTimeline();
      },
    });
  }

  registerContributions();

  I18n.Changed.Connect(() => {
    if (!task.signal.aborted) registerContributions();
  });

  ctx.Disposing.Connect(() => {
    refreshTimer?.cancel();
    copyTimer?.cancel();
  });
}
