import { createKeyed, type MountedSession } from "@opencode/plugin/gui";
import { batch, createSignal, onCleanup, untrack, type Accessor } from "solid-js";
import { createStore, reconcile } from "solid-js/store";

import {
  AcpRpc,
  isTaskActive,
  type ContentBlockDto,
  type TaskStatus,
  type TaskSummary,
  type TimelineItemDto,
  type TimelinePatchEvent,
  type TimelinePatchOp,
  type TimelineSnapshotDto,
  type UsageSummary,
} from "../../rpc.js";
import type { GuiContext } from "../definition.js";
import { retryUnavailable } from "../shared/location.js";

export const ACP_TASKS_TAB_ID = "tasks";

export type TaskListError = "unavailable" | "loadFailed";

interface SessionTasksRecord {
  tasks: TaskSummary[];
  loading: boolean;
  loaded: boolean;
  error: TaskListError | undefined;
}

const EMPTY_TASKS: readonly TaskSummary[] = [];

function sortTasks(tasks: readonly TaskSummary[]): TaskSummary[] {
  return [...tasks].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.id.localeCompare(b.id);
  });
}

function classifyRpcError(error: unknown): TaskListError {
  if (typeof error === "object" && error !== null && "type" in error) {
    const type = error.type;
    if (type === "rpc.unavailable" || type === "rpc.method_not_found") {
      return "unavailable";
    }
  }
  return "loadFailed";
}

function stoppingKey(sessionKey: string, taskId: string): string {
  return `${sessionKey}\n${taskId}`;
}

export function formatTaskTitle(task: Pick<TaskSummary, "title">, ctx: GuiContext): string {
  const trimmed = task.title.trim();
  return trimmed.length > 0 ? trimmed : ctx.t("tasks.untitled");
}

export function formatTaskStatus(status: TaskStatus, ctx: GuiContext): string {
  return ctx.t(`tasks.status.${status}`);
}

export function formatRelativeTime(timestamp: number, now: number, ctx: GuiContext): string {
  const diffMs = Math.max(0, now - timestamp);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return ctx.t("tasks.time.justNow");
  if (minutes < 60) return ctx.t("tasks.time.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return ctx.t("tasks.time.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  return ctx.t("tasks.time.daysAgo", { count: days });
}

function compactNumber(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}

export function formatTokenCount(value: number): string {
  // Promote units before rounding would render the next unit's boundary as "1000k".
  if (value >= 999_500) return `${compactNumber(value / 1_000_000)}M`;
  if (value >= 1_000) return `${compactNumber(value / 1_000)}k`;
  return String(value);
}

export function formatTaskUsage(usage: UsageSummary): string {
  const used = formatTokenCount(usage.used);
  return usage.size > 0 ? `${used} / ${formatTokenCount(usage.size)}` : used;
}

export function formatTaskElapsed(startedAt: number, now: number, ctx: GuiContext): string {
  const total = Math.max(0, Math.floor((now - startedAt) / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  if (total < 60) return ctx.t("tasks.duration.seconds", { count: total });
  if (total < 3600) {
    return ctx.t("tasks.duration.minutesSeconds", {
      minutes: Math.floor(total / 60),
      seconds: pad(total % 60),
    });
  }
  return ctx.t("tasks.duration.hoursMinutes", {
    hours: Math.floor(total / 3600),
    minutes: pad(Math.floor(total / 60) % 60),
  });
}

export interface AcpTaskStore {
  allTasks(sessionKey: string): readonly TaskSummary[];
  runningTasks(sessionKey: string): readonly TaskSummary[];
  getTask(sessionKey: string, taskId: string): TaskSummary | undefined;
  isLoading(sessionKey: string): boolean;
  isLoaded(sessionKey: string): boolean;
  error(sessionKey: string): TaskListError | undefined;
  isStopping(sessionKey: string, taskId: string): boolean;
  selectedTaskId(sessionKey: string): string | null;
  selectTask(sessionKey: string, taskId: string): void;
  clearSelectedTask(sessionKey: string): void;
  openTask(session: MountedSession, taskId: string): void;
  openTaskList(session: MountedSession): void;
  refresh(session: MountedSession): Promise<void>;
  stopTask(session: MountedSession, taskId: string): Promise<boolean>;
}

/**
 * Manages per-session ACP task state via `createKeyed` + host shared SSE (`AcpRpc.events`).
 * Always reads `session.server.client` freshly so multi-server and reconnected sessions stay valid.
 */
export function createAcpTaskStore(ctx: GuiContext): AcpTaskStore {
  const [sessions, setSessions] = createStore<Record<string, SessionTasksRecord | undefined>>({});
  const [stopping, setStopping] = createStore<Record<string, boolean | undefined>>({});
  const [selectedBySession, setSelectedBySession] = createStore<Record<string, string | null | undefined>>({});

  function ensureRecord(sessionKey: string): void {
    if (sessions[sessionKey] !== undefined) return;
    setSessions(sessionKey, {
      tasks: [],
      loading: false,
      loaded: false,
      error: undefined,
    });
  }

  function upsertTask(sessionKey: string, task: TaskSummary): void {
    ensureRecord(sessionKey);
    const current = sessions[sessionKey]?.tasks ?? [];
    const next = current.some((item) => item.id === task.id)
      ? current.map((item) => (item.id === task.id ? task : item))
      : [...current, task];
    setSessions(sessionKey, "tasks", reconcile(sortTasks(next), { key: "id" }));
  }

  function removeTask(sessionKey: string, taskId: string): void {
    const current = sessions[sessionKey]?.tasks;
    if (current === undefined) return;
    const next = current.filter((item) => item.id !== taskId);
    if (next.length !== current.length) {
      setSessions(sessionKey, "tasks", reconcile(next, { key: "id" }));
    }
    if (selectedBySession[sessionKey] === taskId) {
      setSelectedBySession(sessionKey, null);
    }
  }

  // Track the routed session; re-subscribes and re-syncs whenever the session switches,
  // moves directory, or its server reconnects.
  createKeyed(
    () => {
      const session = ctx.sessions.current();
      if (!session?.id || !session.directory || !session.server.connected || !session.server.compatible) {
        return undefined;
      }
      return {
        connected: session.server.connected,
        client: session.server.client,
        key: session.key,
        serverId: session.server.id,
        directory: session.directory,
        id: session.id,
      };
    },
    (target) => {
      const controller = new AbortController();
      onCleanup(() => controller.abort());

      const rpc = target.client.rpc(AcpRpc);
      ensureRecord(target.key);
      setSessions(target.key, { loading: true, error: undefined });

      let listSettled = false;
      const sseUpdated = new Map<string, TaskSummary>();
      const sseRemoved = new Set<string>();

      const unsubUpdated = rpc.events.on(
        "taskUpdated",
        (event) => {
          if (controller.signal.aborted) return;
          if (event.location.directory !== target.directory) return;
          if (event.data.opencodeSessionId !== target.id) return;
          if (!listSettled) {
            sseRemoved.delete(event.data.task.id);
            sseUpdated.set(event.data.task.id, event.data.task);
          }
          upsertTask(target.key, event.data.task);
        },
        { signal: controller.signal },
      );

      const unsubRemoved = rpc.events.on(
        "taskRemoved",
        (event) => {
          if (controller.signal.aborted) return;
          if (event.location.directory !== target.directory) return;
          if (event.data.opencodeSessionId !== target.id) return;
          if (!listSettled) {
            sseUpdated.delete(event.data.taskId);
            sseRemoved.add(event.data.taskId);
          }
          removeTask(target.key, event.data.taskId);
        },
        { signal: controller.signal },
      );

      onCleanup(() => {
        unsubUpdated();
        unsubRemoved();
      });

      void retryUnavailable(
        () =>
          rpc.listTasks(
            { sessionId: target.id },
            { location: { directory: target.directory }, signal: controller.signal },
          ),
        controller.signal,
      )
        .then((result) => {
          if (controller.signal.aborted) return;
          listSettled = true;
          const byId = new Map<string, TaskSummary>();
          for (const task of result.tasks) {
            if (!sseRemoved.has(task.id)) {
              byId.set(task.id, task);
            }
          }
          for (const [id, liveTask] of sseUpdated) {
            const fetched = byId.get(id);
            if (fetched === undefined || liveTask.updatedAt >= fetched.updatedAt) {
              byId.set(id, liveTask);
            }
          }
          batch(() => {
            setSessions(target.key, "tasks", reconcile(sortTasks([...byId.values()]), { key: "id" }));
            setSessions(target.key, { loading: false, loaded: true, error: undefined });
          });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          listSettled = true;
          setSessions(target.key, { loading: false, error: classifyRpcError(error) });
        });
    },
    {
      equals: (a, b) =>
        a.connected === b.connected &&
        a.client === b.client &&
        a.key === b.key &&
        a.serverId === b.serverId &&
        a.directory === b.directory &&
        a.id === b.id,
    },
  );

  // Prune closed shell tabs so per-session state never grows unbounded.
  createKeyed(
    () => [...ctx.sessions.list().map((item) => item.key), ctx.sessions.current()?.key].join("\u0000"),
    () => {
      const keep = new Set(
        [...ctx.sessions.list().map((item) => item.key), ctx.sessions.current()?.key].filter(
          (key): key is string => key !== undefined,
        ),
      );
      batch(() => {
        for (const key of Object.keys(sessions)) {
          if (!keep.has(key)) setSessions(key, undefined);
        }
        for (const key of Object.keys(selectedBySession)) {
          if (!keep.has(key)) setSelectedBySession(key, undefined);
        }
      });
    },
  );

  async function refresh(session: MountedSession): Promise<void> {
    if (!session.id || !session.directory || !session.server.connected || !session.server.compatible) {
      return;
    }
    ensureRecord(session.key);
    setSessions(session.key, { loading: true, error: undefined });
    const rpc = session.server.client.rpc(AcpRpc);
    try {
      const result = await retryUnavailable(() =>
        rpc.listTasks(
          { sessionId: session.id },
          { location: { directory: session.directory }, signal: AbortSignal.timeout(15_000) },
        ),
      );
      batch(() => {
        setSessions(session.key, "tasks", reconcile(sortTasks(result.tasks), { key: "id" }));
        setSessions(session.key, { loading: false, loaded: true, error: undefined });
      });
    } catch (error: unknown) {
      setSessions(session.key, { loading: false, error: classifyRpcError(error) });
    }
  }

  async function stopTask(session: MountedSession, taskId: string): Promise<boolean> {
    const key = stoppingKey(session.key, taskId);
    if (stopping[key]) return false;
    if (!session.server.connected || !session.server.compatible) {
      ctx.toast.show({ title: ctx.t("tasks.stopFailed"), variant: "error" });
      return false;
    }

    setStopping(key, true);
    try {
      const rpc = session.server.client.rpc(AcpRpc);
      const outcome = await rpc.stopTask(
        { sessionId: session.id, taskId },
        { location: { directory: session.directory }, signal: AbortSignal.timeout(15_000) },
      );
      return outcome.status === "ok";
    } catch {
      ctx.toast.show({ title: ctx.t("tasks.stopFailed"), variant: "error" });
      return false;
    } finally {
      setStopping(key, undefined);
    }
  }

  return {
    allTasks: (sessionKey) => sessions[sessionKey]?.tasks ?? EMPTY_TASKS,
    runningTasks: (sessionKey) => {
      const list = sessions[sessionKey]?.tasks;
      if (list === undefined || list.length === 0) return EMPTY_TASKS;
      return list.filter((task) => isTaskActive(task.status));
    },
    getTask: (sessionKey, taskId) => sessions[sessionKey]?.tasks.find((task) => task.id === taskId),
    isLoading: (sessionKey) => sessions[sessionKey]?.loading === true,
    isLoaded: (sessionKey) => sessions[sessionKey]?.loaded === true,
    error: (sessionKey) => sessions[sessionKey]?.error,
    isStopping: (sessionKey, taskId) => stopping[stoppingKey(sessionKey, taskId)] === true,
    selectedTaskId: (sessionKey) => selectedBySession[sessionKey] ?? null,
    selectTask: (sessionKey, taskId) => {
      setSelectedBySession(sessionKey, taskId);
    },
    clearSelectedTask: (sessionKey) => {
      setSelectedBySession(sessionKey, null);
    },
    openTask: (session, taskId) => {
      batch(() => {
        setSelectedBySession(session.key, taskId);
        ctx.layout.open(`${ctx.id}:${ACP_TASKS_TAB_ID}`, session);
      });
    },
    openTaskList: (session) => {
      batch(() => {
        setSelectedBySession(session.key, null);
        ctx.layout.open(`${ctx.id}:${ACP_TASKS_TAB_ID}`, session);
      });
    },
    refresh,
    stopTask,
  };
}

/**
 * Client-side timeline view state before or after history snapshot hydration.
 * `epoch` is `null` only before any snapshot or patch has been received.
 */
export interface TimelineStateDto {
  readonly taskId: string;
  readonly epoch: string | null;
  readonly revision: number;
  readonly currentTurn: number;
  readonly items: readonly TimelineItemDto[];
  readonly loadedFromAgent: boolean;
}

export function createEmptyTimelineState(taskId: string): TimelineStateDto {
  return {
    taskId,
    epoch: null,
    revision: 0,
    currentTurn: 0,
    items: [],
    loadedFromAgent: false,
  };
}

type TextContentBlockDto = Extract<ContentBlockDto, { type: "text" }>;
type TimelinePatchDeltaOp = Extract<TimelinePatchOp, { kind: "delta" }>;

function hasTextBlockMetadata(block: TextContentBlockDto): boolean {
  return block.annotations != null || block._meta != null;
}

function appendContentBlockDto(
  blocks: readonly ContentBlockDto[],
  block: ContentBlockDto,
): { content: ContentBlockDto[]; textDelta: string | null } {
  if (block.type !== "text") {
    return { content: [...blocks, block], textDelta: null };
  }

  if (!hasTextBlockMetadata(block)) {
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.type === "text" && !hasTextBlockMetadata(last)) {
      const next = blocks.slice();
      next[next.length - 1] = { type: "text", text: last.text + block.text };
      return { content: next, textDelta: block.text };
    }
    return {
      content: [...blocks, { type: "text", text: block.text }],
      textDelta: block.text,
    };
  }

  return { content: [...blocks, block], textDelta: block.text };
}

function resolveDeltaBlock(op: TimelinePatchDeltaOp): ContentBlockDto | null {
  if (op.block !== undefined) {
    return op.block;
  }
  if (op.textDelta !== undefined) {
    return { type: "text", text: op.textDelta };
  }
  return null;
}

function synthesizeDeltaItem(op: TimelinePatchDeltaOp, block: ContentBlockDto): TimelineItemDto {
  const { content, textDelta } = appendContentBlockDto([], block);
  const text = textDelta ?? "";

  switch (op.itemType) {
    case "user_message":
      return {
        type: "user_message",
        seq: op.seq,
        turn: op.turn,
        messageId: null,
        content,
        text,
        optimistic: false,
      };
    case "agent_message":
      return {
        type: "agent_message",
        seq: op.seq,
        turn: op.turn,
        messageId: null,
        content,
        text,
      };
    case "agent_thought":
      return {
        type: "agent_thought",
        seq: op.seq,
        turn: op.turn,
        messageId: null,
        content,
        text,
      };
    case "session_message":
      return {
        type: "session_message",
        seq: op.seq,
        turn: op.turn,
        messageId: "",
        senderSessionId: null,
        recipientSessionId: null,
        senderMessageId: null,
        recipientMessageId: null,
        content,
        text,
      };
    case "compaction":
      return {
        type: "compaction",
        seq: op.seq,
        turn: op.turn,
        compactionId: "",
        status: "in_progress",
        summary: content,
        summaryText: text,
        error: null,
      };
  }
}

function upsertItemBySeq(items: TimelineItemDto[], indexBySeq: Map<number, number>, item: TimelineItemDto): void {
  const existingIdx = indexBySeq.get(item.seq);
  if (existingIdx !== undefined) {
    items[existingIdx] = item;
    return;
  }

  const last = items[items.length - 1];
  if (last === undefined || last.seq < item.seq) {
    const idx = items.length;
    items.push(item);
    indexBySeq.set(item.seq, idx);
    return;
  }

  let insertIdx = items.length;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.seq > item.seq) {
      insertIdx = i;
      break;
    }
  }
  items.splice(insertIdx, 0, item);
  for (let i = insertIdx; i < items.length; i += 1) {
    indexBySeq.set(items[i]!.seq, i);
  }
}

function removeItemBySeq(
  items: TimelineItemDto[],
  indexBySeq: Map<number, number>,
  seq: number,
): TimelineItemDto | undefined {
  const existingIdx = indexBySeq.get(seq);
  if (existingIdx === undefined) {
    return undefined;
  }

  const [removed] = items.splice(existingIdx, 1);
  indexBySeq.delete(seq);
  for (let i = existingIdx; i < items.length; i += 1) {
    indexBySeq.set(items[i]!.seq, i);
  }
  return removed;
}

function applyDeltaOp(items: TimelineItemDto[], indexBySeq: Map<number, number>, op: TimelinePatchDeltaOp): void {
  const incomingBlock = resolveDeltaBlock(op);
  if (incomingBlock === null) {
    return;
  }

  const existingIdx = indexBySeq.get(op.seq);
  if (existingIdx === undefined) {
    // Allow live mid-stream deltas to render before history snapshot hydration completes.
    upsertItemBySeq(items, indexBySeq, synthesizeDeltaItem(op, incomingBlock));
    return;
  }

  const existing = items[existingIdx];
  if (existing === undefined || existing.type !== op.itemType) {
    return;
  }

  if (existing.type === "compaction") {
    const { content: summary, textDelta } = appendContentBlockDto(existing.summary ?? [], incomingBlock);
    items[existingIdx] = {
      ...existing,
      summary,
      summaryText: textDelta !== null ? existing.summaryText + textDelta : existing.summaryText,
    };
    return;
  }

  const { content, textDelta } = appendContentBlockDto(existing.content, incomingBlock);
  items[existingIdx] = {
    ...existing,
    content,
    text: textDelta !== null ? existing.text + textDelta : existing.text,
  };
}

/**
 * Purely applies an incremental `TimelinePatchEvent` onto a timeline state.
 * Ignores patches for other tasks or stale revisions within the same epoch,
 * and resets the timeline when a new epoch begins.
 */
export function applyTimelinePatch(state: TimelineSnapshotDto, patch: TimelinePatchEvent): TimelineSnapshotDto;
export function applyTimelinePatch(state: TimelineStateDto, patch: TimelinePatchEvent): TimelineStateDto;
export function applyTimelinePatch(state: TimelineStateDto, patch: TimelinePatchEvent): TimelineStateDto {
  if (patch.taskId !== state.taskId) {
    return state;
  }

  const sameEpoch = state.epoch === patch.epoch;
  if (sameEpoch && patch.revision <= state.revision) {
    return state;
  }

  const epochChanged = state.epoch !== null && !sameEpoch;
  const items: TimelineItemDto[] = epochChanged ? [] : [...state.items];
  const indexBySeq = new Map<number, number>();
  for (let i = 0; i < items.length; i += 1) {
    indexBySeq.set(items[i]!.seq, i);
  }

  let currentTurn = epochChanged ? 0 : state.currentTurn;
  const loadedFromAgent = epochChanged ? false : state.loadedFromAgent;

  for (const op of patch.ops) {
    switch (op.kind) {
      case "append":
        upsertItemBySeq(items, indexBySeq, op.item);
        currentTurn = Math.max(currentTurn, op.item.turn);
        break;
      case "delta":
        applyDeltaOp(items, indexBySeq, op);
        currentTurn = Math.max(currentTurn, op.turn);
        break;
      case "update":
        upsertItemBySeq(items, indexBySeq, op.item);
        currentTurn = Math.max(currentTurn, op.item.turn);
        break;
      case "remove": {
        const removed = removeItemBySeq(items, indexBySeq, op.seq);
        if (removed !== undefined && op.itemType === "user_message") {
          const lastItem = items[items.length - 1];
          if (lastItem === undefined || lastItem.turn < currentTurn) {
            currentTurn = Math.max(0, currentTurn - 1);
          }
        }
        break;
      }
    }
  }

  return {
    taskId: state.taskId,
    epoch: patch.epoch,
    revision: patch.revision,
    currentTurn,
    items,
    loadedFromAgent,
  };
}

/**
 * Merges a server-fetched history snapshot with live patches buffered while
 * the history request was in flight. Patches from prior epochs or with
 * `revision <= snapshot.revision` are discarded; post-snapshot patches in the
 * same epoch (and any subsequent epoch transition recorded after `snapshot.epoch`)
 * are replayed in revision order.
 */
export function mergeTimelineHistory(
  snapshot: TimelineSnapshotDto,
  bufferedPatches: readonly TimelinePatchEvent[],
): TimelineSnapshotDto {
  const taskPatches = bufferedPatches.filter((patch) => patch.taskId === snapshot.taskId);
  if (taskPatches.length === 0) {
    return snapshot;
  }

  const firstMatchingIdx = taskPatches.findIndex((patch) => patch.epoch === snapshot.epoch);
  if (firstMatchingIdx === -1) {
    return snapshot;
  }

  // Group contiguous runs by epoch starting from `snapshot.epoch` so each epoch's
  // revisions are replayed in order while preserving chronological epoch transitions.
  const runs: { epoch: string; patches: TimelinePatchEvent[] }[] = [];
  for (let i = firstMatchingIdx; i < taskPatches.length; i += 1) {
    const patch = taskPatches[i]!;
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun.epoch === patch.epoch) {
      lastRun.patches.push(patch);
    } else {
      runs.push({ epoch: patch.epoch, patches: [patch] });
    }
  }

  let merged: TimelineSnapshotDto = snapshot;
  for (const run of runs) {
    const ordered = [...run.patches].sort((a, b) => a.revision - b.revision);
    for (const patch of ordered) {
      if (patch.epoch === merged.epoch && patch.revision <= merged.revision) {
        continue;
      }
      merged = applyTimelinePatch(merged, patch);
    }
  }

  return merged;
}

export type TimelineHistoryState = "loading" | "ready" | "error";

export interface TaskTimelineControllerOptions {
  /**
   * Called right before an async history snapshot merges into the timeline.
   * Return a callback to run immediately after the synchronous Solid update commits to the DOM.
   */
  readonly onBeforeHistoryMerge?: () => (() => void) | void;
}

export interface TaskTimelineController {
  readonly timeline: Accessor<TimelineStateDto>;
  readonly task: Accessor<TaskSummary | undefined>;
  readonly historyState: Accessor<TimelineHistoryState>;
  readonly historyError: Accessor<string | undefined>;
  readonly notFound: Accessor<boolean>;
  readonly retry: () => void;
}

/**
 * Live-first task timeline controller:
 * 1. Synchronously subscribes to `timelinePatch` SSE events and renders incoming live items immediately.
 * 2. In parallel fetches full history via `rpc.getTaskTimeline` (which hits server memory or runs `session/load`).
 * 3. Seamlessly merges buffered live patches onto the fetched snapshot using `mergeTimelineHistory`.
 * 4. Re-subscribes and re-syncs automatically when `session.server.connected` recovers.
 */
export function createTaskTimelineController(
  session: Accessor<MountedSession>,
  taskId: Accessor<string>,
  store: AcpTaskStore,
  options?: TaskTimelineControllerOptions,
): TaskTimelineController {
  const [timeline, setTimeline] = createSignal<TimelineStateDto>(createEmptyTimelineState(untrack(taskId)));
  const [fetchedTask, setFetchedTask] = createSignal<TaskSummary | undefined>(undefined);
  const [historyState, setHistoryState] = createSignal<TimelineHistoryState>("loading");
  const [historyError, setHistoryError] = createSignal<string | undefined>(undefined);
  const [notFound, setNotFound] = createSignal(false);
  const [reloadToken, setReloadToken] = createSignal(0);

  let activeTargetIdentity: string | undefined;

  createKeyed(
    () => {
      const current = session();
      const id = taskId();
      const token = reloadToken();
      if (!current.id || !current.directory || !id) return undefined;
      return {
        connected: current.server.connected,
        compatible: current.server.compatible,
        client: current.server.client,
        serverId: current.server.id,
        sessionKey: current.key,
        sessionId: current.id,
        directory: current.directory,
        taskId: id,
        token,
      };
    },
    (target) => {
      const identity = `${target.sessionKey}\n${target.taskId}`;
      if (activeTargetIdentity !== identity) {
        activeTargetIdentity = identity;
        batch(() => {
          setTimeline(createEmptyTimelineState(target.taskId));
          setFetchedTask(undefined);
          setNotFound(false);
          setHistoryError(undefined);
          setHistoryState("loading");
        });
      }

      if (!target.connected || !target.compatible) {
        batch(() => {
          setHistoryState("error");
          setHistoryError(undefined);
        });
        return;
      }

      const controller = new AbortController();
      onCleanup(() => controller.abort());

      const rpc = target.client.rpc(AcpRpc);

      let hydrated = false;
      const bufferedPatches: TimelinePatchEvent[] = [];

      // 1. Live-first: register SSE patch listener synchronously before requesting history.
      const unsubscribe = rpc.events.on(
        "timelinePatch",
        (event) => {
          if (controller.signal.aborted) return;
          if (event.location.directory !== target.directory) return;
          if (event.data.opencodeSessionId !== target.sessionId) return;
          if (event.data.taskId !== target.taskId) return;

          const patch = event.data;
          if (!hydrated) {
            bufferedPatches.push(patch);
          }
          setTimeline((previous) => applyTimelinePatch(previous, patch));
        },
        { signal: controller.signal },
      );
      onCleanup(unsubscribe);

      // 2. Fetch history snapshot in parallel without blocking live streaming.
      batch(() => {
        setHistoryState("loading");
        setHistoryError(undefined);
        setNotFound(false);
      });

      void retryUnavailable(
        () =>
          rpc.getTaskTimeline(
            { sessionId: target.sessionId, taskId: target.taskId },
            { location: { directory: target.directory }, signal: controller.signal },
          ),
        controller.signal,
      )
        .then((result) => {
          if (controller.signal.aborted) return;

          if (result.task !== null) {
            setFetchedTask(result.task);
          }

          if (result.timeline !== null) {
            hydrated = true;
            const merged = mergeTimelineHistory(result.timeline, bufferedPatches);
            bufferedPatches.length = 0;

            const afterMerge = options?.onBeforeHistoryMerge?.();
            batch(() => {
              setTimeline(merged);
              setHistoryState("ready");
              setHistoryError(undefined);
              setNotFound(false);
            });
            afterMerge?.();
            return;
          }

          // History failed or task was removed; keep any live items already rendered below.
          batch(() => {
            setNotFound(result.task === null);
            setHistoryError(result.error);
            setHistoryState("error");
          });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          batch(() => {
            setHistoryError(error instanceof Error ? error.message : undefined);
            setHistoryState("error");
          });
        });
    },
    {
      equals: (a, b) =>
        a.connected === b.connected &&
        a.compatible === b.compatible &&
        a.client === b.client &&
        a.serverId === b.serverId &&
        a.sessionKey === b.sessionKey &&
        a.sessionId === b.sessionId &&
        a.directory === b.directory &&
        a.taskId === b.taskId &&
        a.token === b.token,
    },
  );

  return {
    timeline,
    task: () => store.getTask(session().key, taskId()) ?? fetchedTask(),
    historyState,
    historyError,
    notFound,
    retry: () => setReloadToken((value) => value + 1),
  };
}
