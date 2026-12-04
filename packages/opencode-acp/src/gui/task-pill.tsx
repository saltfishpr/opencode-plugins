import { ComposerPill, type ComposerPillProps, type ComposerPillView, type MountedSession } from "@opencode/plugin/gui";
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import { AcpRpc, type TaskSummary } from "../rpc.js";
import type { GuiContext } from "./definition.js";
import { retryUnavailable } from "./shared/location.js";

function keyOf(session: Pick<MountedSession, "server" | "id" | "directory">): string {
  return `${session.server.id}:${session.id}:${session.directory}`;
}

function isActive(status: TaskSummary["status"]): boolean {
  return status !== "completed" && status !== "failed" && status !== "cancelled" && status !== "interrupted";
}

/** Keep a finished task on the pill long enough to notice, then let it fade. */
const RECENT_MS = 5 * 60_000;

function visible(tasks: readonly TaskSummary[]): readonly TaskSummary[] {
  const now = Date.now();
  return tasks.filter((task) => isActive(task.status) || now - task.updatedAt < RECENT_MS);
}

function toneOf(tasks: readonly TaskSummary[]): ComposerPillView["tone"] {
  if (tasks.some((task) => task.status === "failed")) return "danger";
  if (tasks.some((task) => task.status === "waiting_approval" || task.status === "waiting_input")) return "warning";
  return "success";
}

/** The session's ACP task list above the composer. */
export function TaskPill(ctx: GuiContext): ComposerPill {
  const [tasks, setTasks] = createSignal<Record<string, TaskSummary[]>>({});
  const [stopping, setStopping] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const pending = new Set<string>();

  const refresh = async (session: MountedSession): Promise<void> => {
    const key = keyOf(session);
    if (pending.has(key)) return;
    pending.add(key);
    try {
      const result = await retryUnavailable(() =>
        session.server.client.rpc(AcpRpc).listTasks(
          { sessionID: session.id },
          {
            location: { directory: session.directory },
            signal: AbortSignal.timeout(15_000),
          },
        ),
      );
      setTasks((previous) => ({ ...previous, [key]: [...result.tasks] }));
    } catch {
      // Keep the last known list; a transient read failure should not hide tasks.
    } finally {
      pending.delete(key);
    }
  };

  const stop = async (session: MountedSession, task: TaskSummary): Promise<void> => {
    if (stopping() !== undefined) return;
    setStopping(task.taskID);
    setError(undefined);
    try {
      await session.server.client.rpc(AcpRpc).stopTask(
        { taskID: task.taskID },
        {
          location: { directory: task.directory },
          signal: AbortSignal.timeout(15_000),
        },
      );
      await refresh(session);
    } catch {
      setError(ctx.t("tasks.pill.stopFailed"));
    } finally {
      setStopping(undefined);
    }
  };

  createEffect(() => {
    const session = ctx.sessions.current();
    if (session === undefined) return;

    setError(undefined);
    void refresh(session);
    const server = session.server;
    if (!server.connected || !server.compatible) return;

    const off = server.client.rpc(AcpRpc).events.on("taskChanged", (event) => {
      if (event.data.sessionID === session.id) void refresh(session);
    });
    // A missed event (reconnect, reload) must not hide a newly started task.
    const timer = setInterval(() => void refresh(session), 10_000);

    onCleanup(() => {
      off();
      clearInterval(timer);
    });
  });

  const listFor = (session: MountedSession): readonly TaskSummary[] => tasks()[keyOf(session)] ?? [];

  const view = (session: MountedSession): ComposerPillView | undefined => {
    const list = visible(listFor(session));
    if (list.length === 0) return undefined;

    const waiting = list.filter((task) => task.status === "waiting_approval" || task.status === "waiting_input").length;
    return {
      label:
        waiting > 0
          ? ctx.t("tasks.pill.waiting", { count: waiting })
          : ctx.t("tasks.pill.count", { count: list.length }),
      icon: "status",
      tone: toneOf(list),
      title: ctx.t("tasks.pill.title"),
    };
  };

  const menu = (input: ComposerPillProps) => {
    const session = input.session;
    const list = () => visible(listFor(session));

    return (
      <div class="acp-task-pill">
        <div class="acp-task-pill-heading">{ctx.t("tasks.pill.title")}</div>
        <Show when={list().length > 0} fallback={<p class="acp-pill-message">{ctx.t("tasks.pill.empty")}</p>}>
          <For each={list()}>
            {(task) => (
              <div class="acp-task-row">
                <div class="acp-task-copy">
                  <span class="acp-task-title" dir="auto">
                    {task.title}
                  </span>
                  <span class="acp-task-meta">
                    {task.agentName} · {ctx.t(`tasks.status.${task.status}`)}
                  </span>
                </div>
                <Show when={isActive(task.status)}>
                  <ctx.ui.Button
                    size="small"
                    variant="ghost-muted"
                    busy={stopping() === task.taskID}
                    onClick={() => void stop(session, task)}
                  >
                    {ctx.t("tasks.pill.stop")}
                  </ctx.ui.Button>
                </Show>
              </div>
            )}
          </For>
        </Show>
        <Show when={error()}>{(text: () => string) => <p class="acp-error">{text()}</p>}</Show>
      </div>
    );
  };

  return {
    id: "acp-tasks",
    order: 20,
    show: (input) => view(input.session),
    menu,
  };
}
