import type { Panel, PanelProps, PanelTab } from "@opencode/plugin/gui";
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { AcpRpc, type TaskDetailView, type TaskEntryView } from "../../rpc.js";
import type { GuiContext } from "../definition.js";
import { retryUnavailable } from "../shared/location.js";
import { parseTaskTabID, type TasksStore } from "./store.js";
import { formatElapsed, isActive, TaskStatusIcon } from "./tasks-pill.js";

export function createTaskPanel(ctx: GuiContext, store: TasksStore): Panel {
  const tabCache = new Map<string, { title: string; tab: PanelTab }>();

  return {
    id: "task",
    region: "side",
    transient: true,
    list(input) {
      const tasks = store.tasksOf(input.session);
      const byID = new Map(tasks.map((task) => [task.id, task]));
      const result: PanelTab[] = [];

      for (const id of input.open) {
        const taskID = parseTaskTabID(id);
        if (taskID === undefined) continue;
        const task = byID.get(taskID);
        if (task === undefined) continue;

        const title = `${task.agentName} · ${task.description}`;
        const cached = tabCache.get(id);
        if (cached !== undefined && cached.title === title) {
          result.push(cached.tab);
          continue;
        }
        const tab: PanelTab = {
          id,
          title,
          closable: "hover",
        };
        tabCache.set(id, { title, tab });
        result.push(tab);
      }
      return result;
    },
    render(props: PanelProps) {
      return <TaskPanelView ctx={ctx} store={store} props={props} />;
    },
  };
}

function TaskPanelView(props: { ctx: GuiContext; store: TasksStore; props: PanelProps }) {
  const ctx = props.ctx;
  const [detail, setDetail] = createSignal<TaskDetailView | undefined>();
  const [loading, setLoading] = createSignal(true);
  const [stopping, setStopping] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());

  let scroller: { scrollTop: number; scrollHeight: number; clientHeight: number } | undefined;
  let stickyBottom = true;

  const taskID = createMemo(() => parseTaskTabID(props.props.tab.id));
  const version = createMemo(() => {
    const id = taskID();
    return id === undefined ? 0 : props.store.versionOf(id);
  });

  createEffect(() => {
    const id = taskID();
    const session = props.props.session;
    version();

    if (id === undefined) {
      setDetail(undefined);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    onCleanup(() => controller.abort());

    void retryUnavailable(
      () =>
        session.server.client
          .rpc(AcpRpc)
          .getTask(
            { sessionID: session.id, taskID: id },
            { location: { directory: session.directory }, signal: controller.signal },
          ),
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        setDetail(result.task);
        setLoading(false);
        if (stickyBottom && scroller !== undefined) {
          queueMicrotask(() => {
            if (scroller !== undefined) scroller.scrollTop = scroller.scrollHeight;
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  });

  createEffect(() => {
    const current = detail();
    if (current === undefined || !isActive(current.status)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    onCleanup(() => clearInterval(timer));
  });

  const handleStop = async () => {
    const id = taskID();
    if (id === undefined || stopping()) return;
    setStopping(true);
    try {
      await props.store.cancelTask(props.props.session, id);
    } finally {
      setStopping(false);
    }
  };

  const onScroll = () => {
    if (scroller === undefined) return;
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    stickyBottom = distance < 40;
  };

  return (
    <div class="acp-task-panel">
      <Show
        when={detail()}
        fallback={
          <div class="acp-task-panel-empty">
            <Show when={!loading()} fallback={<ctx.ui.Loader size="small" />}>
              <span>{ctx.t("tasks.notFound")}</span>
            </Show>
          </div>
        }
      >
        {(task: () => TaskDetailView) => {
          const active = () => isActive(task().status);
          const elapsed = () => formatElapsed((task().completedAt ?? now()) - task().startedAt);
          return (
            <>
              <header class="acp-task-panel-header">
                <div class="acp-task-panel-meta">
                  <span class={`acp-task-icon acp-task-status-${task().status}`}>
                    <TaskStatusIcon ctx={ctx} status={task().status} />
                  </span>
                  <span class="acp-task-panel-status">{ctx.t(`tasks.status.${task().status}`)}</span>
                  <Separator />
                  <span class="acp-task-panel-elapsed">{elapsed()}</span>
                  <Separator />
                  <span class="acp-task-panel-agent" dir="auto">
                    {task().agentName}
                  </span>
                  <Show when={task().model}>
                    {(model: () => string) => (
                      <>
                        <Separator />
                        <span class="acp-task-panel-model" dir="ltr">
                          {model()}
                        </span>
                      </>
                    )}
                  </Show>
                  <Show when={task().mode}>
                    {(mode: () => string) => (
                      <>
                        <Separator />
                        <span class="acp-task-panel-mode">{mode()}</span>
                      </>
                    )}
                  </Show>
                </div>
                <Show when={active()}>
                  <ctx.ui.Button variant="ghost-muted" size="small" busy={stopping()} onClick={() => void handleStop()}>
                    {ctx.t("tasks.stop")}
                  </ctx.ui.Button>
                </Show>
              </header>

              <div class="acp-task-panel-body" ref={scroller} onScroll={onScroll}>
                <For each={task().entries}>{(entry) => <TaskEntryRow ctx={ctx} entry={entry} />}</For>
              </div>
            </>
          );
        }}
      </Show>
    </div>
  );
}

function Separator() {
  return (
    <span class="acp-task-panel-sep" aria-hidden="true">
      ·
    </span>
  );
}

function TaskEntryRow(props: { ctx: GuiContext; entry: TaskEntryView }) {
  const ctx = props.ctx;
  return (
    <Switch>
      <Match when={props.entry.kind === "prompt"}>
        <div class="acp-task-entry acp-task-entry-prompt">
          <div class="acp-task-entry-label">{ctx.t("tasks.entry.prompt")}</div>
          <div class="acp-task-entry-text" dir="auto">
            {props.entry.text}
          </div>
        </div>
      </Match>
      <Match when={props.entry.kind === "reasoning"}>
        <details class="acp-task-entry acp-task-entry-reasoning">
          <summary>{ctx.t("tasks.entry.thinking")}</summary>
          <div class="acp-task-entry-text" dir="auto">
            {props.entry.text}
          </div>
        </details>
      </Match>
      <Match when={props.entry.kind === "text" || props.entry.kind === "plan"}>
        <div class="acp-task-entry acp-task-entry-markdown">
          <ctx.ui.Markdown text={props.entry.text} />
        </div>
      </Match>
      <Match when={props.entry.kind === "tool"}>
        <details class="acp-task-entry acp-task-entry-tool">
          <summary class="acp-task-tool-summary">
            <span class={`acp-task-tool-status acp-task-tool-${props.entry.toolStatus ?? "running"}`}>
              <Switch fallback={<ctx.ui.Loader size="small" />}>
                <Match when={props.entry.toolStatus === "completed"}>
                  <ctx.ui.Icon name="check" size="small" />
                </Match>
                <Match when={props.entry.toolStatus === "error"}>
                  <ctx.ui.Icon name="close" size="small" />
                </Match>
              </Switch>
            </span>
            <span class="acp-task-tool-title" dir="auto">
              {props.entry.toolTitle ?? props.entry.text}
            </span>
          </summary>
          <Show when={props.entry.toolOutput}>
            {(output: () => string) => (
              <pre class="acp-task-tool-output" dir="ltr">
                <code>{output()}</code>
              </pre>
            )}
          </Show>
        </details>
      </Match>
      <Match when={props.entry.kind === "error"}>
        <div class="acp-task-entry acp-task-entry-error" role="alert">
          {props.entry.text}
        </div>
      </Match>
      <Match when={props.entry.kind === "notice"}>
        <div class="acp-task-entry acp-task-entry-notice">{props.entry.text}</div>
      </Match>
    </Switch>
  );
}
