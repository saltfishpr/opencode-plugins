import type { Cleanup, MountedSession, ServerRef } from "@opencode/plugin/gui";
import { createEffect, createSignal } from "solid-js";
import { AcpRpc, type TaskSummaryView } from "../../rpc.js";
import type { GuiContext } from "../definition.js";
import { retryUnavailable } from "../shared/location.js";

export interface TasksStore {
  tasksOf(session: MountedSession): readonly TaskSummaryView[];
  versionOf(taskID: string): number;
  refresh(session: MountedSession): Promise<void>;
  cancelTask(session: MountedSession, taskID: string): Promise<void>;
  openTask(session: MountedSession, taskID: string): void;
  dispose(): void;
}

export const TASK_TAB_PREFIX = "task:";

export function taskTabID(taskID: string): string {
  return `${TASK_TAB_PREFIX}${taskID}`;
}

export function parseTaskTabID(id: string): string | undefined {
  return id.startsWith(TASK_TAB_PREFIX) ? id.slice(TASK_TAB_PREFIX.length) : undefined;
}

/**
 * Tracks ACP Tasks per OpenCode session via `AcpRpc` events and on-demand sync.
 */
export function createTasksStore(ctx: GuiContext): TasksStore {
  const [bySession, setBySession] = createSignal<Record<string, readonly TaskSummaryView[]>>({});
  const [versions, setVersions] = createSignal<Record<string, number>>({});
  const attached = new Map<string, { readonly client: unknown; readonly dispose: Cleanup }>();
  const lifetime = new AbortController();

  const bumpVersion = (taskID: string): void => {
    setVersions((current) => ({ ...current, [taskID]: (current[taskID] ?? 0) + 1 }));
  };

  const upsertTask = (serverID: string, sessionID: string, task: TaskSummaryView): void => {
    const key = `${serverID}\n${sessionID}`;
    setBySession((current) => {
      const existing = current[key] ?? [];
      const index = existing.findIndex((item) => item.id === task.id);
      const next = index < 0 ? [task, ...existing] : existing.map((item, i) => (i === index ? task : item));
      next.sort((a, b) => b.startedAt - a.startedAt);
      return { ...current, [key]: next };
    });
    bumpVersion(task.id);
  };

  const refresh = async (session: MountedSession): Promise<void> => {
    if (session.pending || !session.server.connected || !session.server.compatible) return;
    try {
      const result = await retryUnavailable(
        () =>
          session.server.client
            .rpc(AcpRpc)
            .listTasks(
              { sessionID: session.id },
              { location: { directory: session.directory }, signal: lifetime.signal },
            ),
        lifetime.signal,
      );
      setBySession((current) => ({ ...current, [session.key]: result.tasks }));
    } catch {
      // Server may be offline or running an older plugin version; keep last known list.
    }
  };

  // Subscribe to `taskUpdated` events on every connected server.
  createEffect(() => {
    const ids = new Set(ctx.servers.list());

    for (const [id, entry] of [...attached]) {
      const server = ctx.servers.get(id);
      if (ids.has(id) && server !== undefined && server.client === entry.client) continue;
      entry.dispose();
      attached.delete(id);
    }

    for (const id of ids) {
      const server = ctx.servers.get(id);
      if (server === undefined || !server.connected || !server.compatible) continue;

      const existing = attached.get(id);
      if (existing?.client === server.client) continue;
      existing?.dispose();

      const dispose = attachServer(server, upsertTask);
      attached.set(id, { client: server.client, dispose });
    }
  });

  // Sync the current session's tasks whenever the user switches sessions or reconnects.
  createEffect(() => {
    const session = ctx.sessions.current();
    if (session === undefined || session.pending) return;
    if (!session.server.connected || !session.server.compatible) return;
    void refresh(session);
  });

  const showCancelFailed = (): void => {
    ctx.toast.show({
      title: ctx.t("tasks.title"),
      description: ctx.t("tasks.cancelFailed"),
      variant: "error",
    });
  };

  const cancelTask = async (session: MountedSession, taskID: string): Promise<void> => {
    try {
      const result = await session.server.client
        .rpc(AcpRpc)
        .cancelTask({ sessionID: session.id, taskID }, { location: { directory: session.directory } });
      if (result.status !== "ok") showCancelFailed();
    } catch {
      showCancelFailed();
    }
  };

  const openTask = (session: MountedSession, taskID: string): void => {
    ctx.layout.open(`${ctx.id}:${taskTabID(taskID)}`, session);
  };

  return {
    tasksOf: (session) => bySession()[session.key] ?? [],
    versionOf: (taskID) => versions()[taskID] ?? 0,
    refresh,
    cancelTask,
    openTask,
    dispose() {
      lifetime.abort();
      for (const entry of attached.values()) entry.dispose();
      attached.clear();
      setBySession({});
      setVersions({});
    },
  };
}

function attachServer(
  server: ServerRef,
  onTask: (serverID: string, sessionID: string, task: TaskSummaryView) => void,
): Cleanup {
  const rpc = server.client.rpc(AcpRpc);
  return rpc.events.on("taskUpdated", (event) => {
    onTask(server.id, event.data.sessionID, event.data.task);
  });
}
