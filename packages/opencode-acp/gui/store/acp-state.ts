import type { TaskSummary, TimelinePatchEvent, TimelineSnapshotDto } from "../../src/rpc";
import { isTaskActive } from "../../src/shared";
import { createTimelineResources, type TimelineResources } from "../resources";
import { callAcpRpc, parseAcpEvent, type AcpEventData, type ParsedAcpEvent } from "../rpc-client";
import { applyPatch, replayBufferedPatches } from "./timeline-reducer";

export const ACP_PANEL_ID = "acp";

export { isTaskActive };

export type TaskListError = "unavailable" | "loadFailed";
export type TimelineStatus = "loading" | "ready" | "error";

export interface TimelineScrollState {
  readonly y: number;
  readonly maxY: number;
  readonly fy: number;
  readonly jump: number;
}

export interface SessionTarget {
  readonly serverId: string;
  readonly sessionId: string;
  readonly directory: string;
  readonly key: string;
}

export interface ActiveTimeline {
  readonly serverId: string;
  readonly sessionId: string;
  readonly sessionKey: string;
  readonly directory: string;
  readonly taskId: string;
  readonly status: TimelineStatus;
  readonly error: string | undefined;
  readonly notFound: boolean;
  readonly state: TimelineSnapshotDto | null;
  readonly fetchedTask: TaskSummary | undefined;
  itemVersion(seq: number): number;
}

export interface AcpHotState {
  readonly selectedBySession: Record<string, string>;
}

export interface AcpState {
  readonly resources: TimelineResources;
  tasksVersion(): number;
  timelineVersion(): number;
  resolveSession(sessionId: string, directoryHint?: string): SessionTarget | null;
  serverStatus(serverId: string): { connected: boolean; compatible: boolean };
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
  openTask(sessionId: string, taskId: string): void;
  openTaskList(sessionId: string): void;
  needsSessionLoad(target: SessionTarget): boolean;
  ensureSessionLoaded(target: SessionTarget): void;
  refresh(target: SessionTarget): Promise<void>;
  stopTask(target: SessionTarget, taskId: string): Promise<boolean>;
  getTimeline(target: SessionTarget, taskId: string): ActiveTimeline;
  retryTimeline(target: SessionTarget, taskId: string): void;
  teardownTimeline(): void;
  timelineScroll(taskId: string): TimelineScrollState;
  noteTimelineScroll(taskId: string, y: number, maxY: number): void;
  jumpTimelineToBottom(taskId: string): void;
  bumpItem(seq: number): void;
  itemVersion(seq: number): number;
  isExpanded(key: string, defaultValue: boolean): boolean;
  toggleExpanded(seq: number, key: string, defaultValue: boolean): void;
  saveHotState(): AcpHotState;
  loadHotState(raw: unknown): void;
}

interface SessionTasksRecord {
  directory: string;
  tasks: TaskSummary[];
  loaded: boolean;
  error: TaskListError | undefined;
  pendingEvents?: Map<string, TaskSummary | null>;
}

interface ActiveTimelineInternal extends ActiveTimeline {
  status: TimelineStatus;
  error: string | undefined;
  notFound: boolean;
  state: TimelineSnapshotDto | null;
  fetchedTask: TaskSummary | undefined;
  buffered: TimelinePatchEvent[];
  readonly expanded: Map<string, boolean>;
  readonly itemVer: Map<number, number>;
  scroll: TimelineScrollState;
  fetchGen: number;
  resyncScheduled: boolean;
  resyncTimer?: TaskHandle;
}

const EMPTY_TASKS: readonly TaskSummary[] = [];
const RESYNC_DELAY_SECONDS = 0.15;
const MAX_HOT_SELECTED = 64;
const MAX_HOT_LEN = 512;
const EMPTY_TIMELINE_SCROLL: TimelineScrollState = Object.freeze({ y: 0, maxY: 0, fy: 0, jump: 0 });

const sessionKeyOf = (serverId: string, sessionId: string) => `${serverId}\n${sessionId}`;
const stopKeyOf = (sessionKey: string, taskId: string) => `${sessionKey}\n${taskId}`;

function emptyScroll(jump: number): TimelineScrollState {
  return jump === 0 ? EMPTY_TIMELINE_SCROLL : { y: 0, maxY: 0, fy: 0, jump };
}

function sortTasks(tasks: readonly TaskSummary[]): TaskSummary[] {
  return [...tasks].sort((a, b) =>
    b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : a.id.localeCompare(b.id),
  );
}

function isSafeHotString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_HOT_LEN &&
    value !== "__proto__" &&
    value !== "constructor" &&
    value !== "prototype"
  );
}

export function createAcpState(ctx: WindowContext): AcpState {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");

  // Dual signals isolate task-list views (pill/tab/list) from high-frequency timeline updates.
  const tasksChanged = ctx.CreateSignal<[]>();
  const timelineChanged = ctx.CreateSignal<[]>();

  const sessions = new Map<string, SessionTasksRecord>();
  const selectedBySession = new Map<string, string | null>();
  const stoppingTasks = new Set<string>();
  const lastServerReady = new Map<string, boolean>();
  let activeTimeline: ActiveTimelineInternal | null = null;

  const notifyTasks = () => {
    if (!task.signal.aborted) tasksChanged.Fire();
  };
  const notifyTimeline = () => {
    if (!task.signal.aborted) timelineChanged.Fire();
  };

  function bumpItem(seq: number): void {
    if (activeTimeline === null) return;
    activeTimeline.itemVer.set(seq, (activeTimeline.itemVer.get(seq) ?? 0) + 1);
    notifyTimeline();
  }

  function timelineScroll(taskId: string): TimelineScrollState {
    return activeTimeline !== null && activeTimeline.taskId === taskId ? activeTimeline.scroll : EMPTY_TIMELINE_SCROLL;
  }

  function noteTimelineScroll(taskId: string, y: number, maxY: number): void {
    const tl = activeTimeline;
    if (tl === null || tl.taskId !== taskId) return;
    const safeMaxY = Number.isFinite(maxY) ? Math.max(0, maxY) : 0;
    const safeY = Number.isFinite(y) ? Math.min(safeMaxY, Math.max(0, y)) : 0;
    if (safeY === tl.scroll.y && safeMaxY === tl.scroll.maxY) return;
    const fy = safeMaxY > 0 ? safeY / safeMaxY : 0;
    tl.scroll = { y: safeY, maxY: safeMaxY, fy, jump: tl.scroll.jump };
    notifyTimeline();
  }

  function jumpTimelineToBottom(taskId: string): void {
    const tl = activeTimeline;
    if (tl === null || tl.taskId !== taskId) return;
    if (tl.scroll.maxY <= 0) return;
    tl.scroll = { y: tl.scroll.maxY, maxY: tl.scroll.maxY, fy: 1, jump: tl.scroll.jump + 1 };
    notifyTimeline();
  }

  const resources = createTimelineResources(ctx, bumpItem);

  function currentServerKey(): string {
    return Servers.Current() ?? Servers.List().find((s) => s.isLocal)?.key ?? Servers.List()[0]?.key ?? "local";
  }

  function serverStatus(serverId: string): { connected: boolean; compatible: boolean } {
    const info = Servers.List().find((s) => s.key === serverId);
    const health = Servers.Health(serverId);
    if (info === undefined) return { connected: Server.IsLive(), compatible: true };
    const incompatible = info.state === "incompatible" || health?.incompatible === true;
    return {
      connected: info.state === "ready" && health?.healthy !== false && !incompatible,
      compatible: !incompatible,
    };
  }

  function resolveSession(sessionId: string, directoryHint?: string): SessionTarget | null {
    if (!sessionId) return null;
    const info = Sessions.Get(sessionId) ?? (Sessions.Routed()?.id === sessionId ? Sessions.Routed() : null);
    const serverId = info?.serverId || currentServerKey();
    const directory = info?.directory || directoryHint || "";
    if (!directory) return null;
    return { serverId, sessionId, directory, key: sessionKeyOf(serverId, sessionId) };
  }

  function trackedSessionKeys(): Set<string> {
    const keep = new Set<string>();
    const routed = Sessions.Routed();
    if (routed != null && routed.id !== "") keep.add(sessionKeyOf(routed.serverId || currentServerKey(), routed.id));
    for (const s of Sessions.Open()) {
      if (s.id !== "") keep.add(sessionKeyOf(s.serverId || currentServerKey(), s.id));
    }
    return keep;
  }

  function ensureRecord(sessionKey: string, directory: string): SessionTasksRecord {
    let record = sessions.get(sessionKey);
    if (record === undefined) {
      record = { directory, tasks: [], loaded: false, error: undefined };
      sessions.set(sessionKey, record);
    } else if (directory !== "" && record.directory !== directory) {
      record.directory = directory;
    }
    return record;
  }

  // Layer 2: single active timeline -----------------------------------------------------------------

  function teardownTimeline(): void {
    const current = activeTimeline;
    activeTimeline = null;
    if (current !== null) {
      current.fetchGen += 1;
      current.resyncTimer?.cancel();
      current.resyncTimer = undefined;
      current.resyncScheduled = false;
    }
    resources.clear();
  }

  function scheduleTimelineResync(tl: ActiveTimelineInternal): void {
    if (tl.resyncScheduled || task.signal.aborted) return;
    tl.resyncScheduled = true;
    tl.resyncTimer = task.delay(RESYNC_DELAY_SECONDS, () => {
      tl.resyncTimer = undefined;
      tl.resyncScheduled = false;
      if (!task.signal.aborted && activeTimeline === tl) void fetchTimeline(tl, true);
    });
  }

  async function fetchTimeline(tl: ActiveTimelineInternal, clearBuffered: boolean): Promise<void> {
    const gen = ++tl.fetchGen;
    tl.resyncTimer?.cancel();
    tl.resyncTimer = undefined;
    tl.resyncScheduled = false;

    const status = serverStatus(tl.serverId);
    if (!status.connected || !status.compatible) {
      tl.buffered = [];
      tl.status = "error";
      tl.error = undefined;
      notifyTimeline();
      return;
    }

    const shouldNotifyLoading = tl.status !== "loading" || tl.error !== undefined;
    tl.status = "loading";
    tl.error = undefined;
    tl.notFound = false;
    if (clearBuffered) tl.buffered = [];
    if (shouldNotifyLoading) notifyTimeline();

    const isCancelled = () => task.signal.aborted || activeTimeline !== tl || tl.fetchGen !== gen;
    const result = await callAcpRpc(
      Server,
      "getTaskTimeline",
      { sessionId: tl.sessionId, taskId: tl.taskId },
      { server: tl.serverId, directory: tl.directory, isCancelled },
    );
    if (isCancelled()) return;

    const patches = tl.buffered;
    tl.buffered = [];

    if (!result.ok) {
      tl.status = "error";
      tl.error = result.message;
      notifyTimeline();
      return;
    }

    if (result.output.task !== null) tl.fetchedTask = result.output.task;

    if (result.output.timeline !== null) {
      const prevState = tl.state;
      const replayed = replayBufferedPatches(result.output.timeline, patches);
      if (prevState !== null && prevState.epoch !== replayed.state.epoch) {
        resources.clear();
        tl.expanded.clear();
        tl.itemVer.clear();
        tl.scroll = emptyScroll(tl.scroll.jump);
      } else if (prevState !== null) {
        // Resync over an existing state: bump item versions so `ui.each` refreshes updated rows.
        for (const item of replayed.state.items) tl.itemVer.set(item.seq, (tl.itemVer.get(item.seq) ?? 0) + 1);
      }
      tl.state = replayed.state;
      tl.status = "ready";
      tl.error = undefined;
      tl.notFound = false;
      notifyTimeline();
      if (replayed.resync) scheduleTimelineResync(tl);
      return;
    }

    tl.notFound = result.output.task === null;
    tl.error = result.output.error;
    tl.status = "error";
    notifyTimeline();
  }

  function matchesActive(target: SessionTarget, taskId: string): boolean {
    return (
      activeTimeline !== null &&
      activeTimeline.sessionKey === target.key &&
      activeTimeline.taskId === taskId &&
      activeTimeline.directory === target.directory
    );
  }

  function getTimeline(target: SessionTarget, taskId: string): ActiveTimeline {
    if (matchesActive(target, taskId)) return activeTimeline!;

    teardownTimeline();
    const itemVer = new Map<number, number>();
    const created: ActiveTimelineInternal = {
      serverId: target.serverId,
      sessionId: target.sessionId,
      sessionKey: target.key,
      directory: target.directory,
      taskId,
      status: "loading",
      error: undefined,
      notFound: false,
      state: null,
      fetchedTask: undefined,
      buffered: [],
      expanded: new Map(),
      itemVer,
      scroll: EMPTY_TIMELINE_SCROLL,
      fetchGen: 0,
      resyncScheduled: false,
      itemVersion: (seq) => itemVer.get(seq) ?? 0,
    };
    activeTimeline = created;
    task.defer(() => {
      if (!task.signal.aborted && activeTimeline === created && created.fetchGen === 0) {
        void fetchTimeline(created, false);
      }
    });
    return created;
  }

  function retryTimeline(target: SessionTarget, taskId: string): void {
    if (matchesActive(target, taskId)) void fetchTimeline(activeTimeline!, true);
    else getTimeline(target, taskId);
  }

  // Layer 1: multi-session lightweight task lists ---------------------------------------------------

  async function fetchSessionTasks(target: SessionTarget): Promise<void> {
    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) return;

    const record = ensureRecord(target.key, target.directory);
    const events = new Map<string, TaskSummary | null>();
    record.pendingEvents = events;
    record.error = undefined;
    notifyTasks();

    const isCancelled = () => task.signal.aborted || sessions.get(target.key)?.pendingEvents !== events;
    const result = await callAcpRpc(
      Server,
      "listTasks",
      { sessionId: target.sessionId },
      { server: target.serverId, directory: target.directory, isCancelled },
    );
    if (isCancelled()) return;
    record.pendingEvents = undefined;

    if (!result.ok) {
      record.error =
        result.type === "rpc.unavailable" || result.type === "rpc.method_not_found" || result.status === 404
          ? "unavailable"
          : "loadFailed";
      notifyTasks();
      return;
    }

    const byId = new Map(result.output.tasks.map((item) => [item.id, item] as const));
    for (const [id, liveTask] of events) {
      if (liveTask === null) byId.delete(id);
      else if (liveTask.updatedAt >= (byId.get(id)?.updatedAt ?? -Infinity)) byId.set(id, liveTask);
    }
    record.tasks = sortTasks([...byId.values()]);
    record.loaded = true;
    record.error = undefined;
    notifyTasks();
  }

  function needsSessionLoad(target: SessionTarget): boolean {
    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) return false;
    const existing = sessions.get(target.key);
    return !(
      existing !== undefined &&
      existing.directory === target.directory &&
      (existing.loaded || existing.pendingEvents !== undefined || existing.error !== undefined)
    );
  }

  function attachRouted(session: Session | null | undefined, forceReload = false, retryError = false): void {
    const keep = trackedSessionKeys();
    for (const key of [...sessions.keys()]) if (!keep.has(key)) sessions.delete(key);
    for (const key of [...selectedBySession.keys()]) if (!keep.has(key)) selectedBySession.delete(key);
    if (activeTimeline !== null && !keep.has(activeTimeline.sessionKey)) teardownTimeline();

    if (session == null || session.id === "" || session.directory === "") {
      if (activeTimeline !== null) teardownTimeline();
      return;
    }
    const serverId = session.serverId || currentServerKey();
    const sessionKey = sessionKeyOf(serverId, session.id);
    const selectedId = selectedBySession.get(sessionKey) ?? null;
    if (
      activeTimeline !== null &&
      (activeTimeline.sessionKey !== sessionKey ||
        activeTimeline.taskId !== selectedId ||
        activeTimeline.directory !== session.directory)
    ) {
      teardownTimeline();
    }

    const status = serverStatus(serverId);
    const ready = status.connected && status.compatible;
    lastServerReady.set(serverId, ready);
    if (!ready) return;

    const target: SessionTarget = { serverId, sessionId: session.id, directory: session.directory, key: sessionKey };
    const existing = sessions.get(sessionKey);
    const dirChanged = existing !== undefined && existing.directory !== target.directory;
    if (
      forceReload ||
      existing === undefined ||
      dirChanged ||
      (!existing.loaded && existing.pendingEvents === undefined && (retryError || existing.error === undefined))
    ) {
      void fetchSessionTasks(target);
    }

    if (
      activeTimeline !== null &&
      (forceReload || (activeTimeline.status === "error" && !activeTimeline.notFound && (retryError || dirChanged)))
    ) {
      void fetchTimeline(activeTimeline, true);
    }
  }

  function handleServerReadinessChange(connectedEvent?: boolean): void {
    const routed = Sessions.Routed();
    const activeServerId = routed?.serverId || currentServerKey();
    if (connectedEvent === false) {
      lastServerReady.set(activeServerId, false);
      notifyTasks();
      notifyTimeline();
      return;
    }

    const serverIds = new Set<string>([activeServerId, ...Servers.List().map((s) => s.key)]);
    const routedKey =
      routed != null && routed.id !== "" && routed.directory !== "" ? sessionKeyOf(activeServerId, routed.id) : null;

    let routedRecovered = false;
    for (const serverId of serverIds) {
      const wasReady = lastServerReady.get(serverId);
      const status = serverStatus(serverId);
      const nowReady = status.connected && status.compatible;
      lastServerReady.set(serverId, nowReady);
      if (wasReady === false && nowReady) {
        const prefix = `${serverId}\n`;
        const keepKey = serverId === activeServerId ? routedKey : null;
        for (const [key, record] of sessions) {
          if (key.startsWith(prefix) && key !== keepKey) {
            record.loaded = false;
            record.pendingEvents = undefined;
            record.error = undefined;
          }
        }
        if (serverId === activeServerId) routedRecovered = true;
      }
    }

    attachRouted(routed, routedRecovered, true);
    notifyTasks();
    notifyTimeline();
  }

  async function stopTask(target: SessionTarget, taskId: string): Promise<boolean> {
    const key = stopKeyOf(target.key, taskId);
    if (stoppingTasks.has(key)) return false;

    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) {
      Toast.Error(I18n.T("tasks.stopFailed"));
      return false;
    }

    stoppingTasks.add(key);
    notifyTasks();
    try {
      const result = await callAcpRpc(
        Server,
        "stopTask",
        { sessionId: target.sessionId, taskId },
        { server: target.serverId, directory: target.directory },
      );
      if (task.signal.aborted) return false;
      if (!result.ok) {
        Toast.Error(I18n.T("tasks.stopFailed"));
        return false;
      }
      return result.output.status === "ok";
    } finally {
      stoppingTasks.delete(key);
      notifyTasks();
    }
  }

  function handleAcpEvent(parsed: ParsedAcpEvent, rawServerId: unknown): void {
    if (task.signal.aborted) return;

    const serverId = typeof rawServerId === "string" && rawServerId !== "" ? rawServerId : currentServerKey();
    const { directory } = parsed;
    const opencodeSessionId = parsed.data.opencodeSessionId;
    if (opencodeSessionId === "") return;

    const sessionKey = sessionKeyOf(serverId, opencodeSessionId);
    if (!trackedSessionKeys().has(sessionKey)) return;

    const existing = sessions.get(sessionKey);
    if (
      existing !== undefined &&
      directory !== undefined &&
      existing.directory !== "" &&
      existing.directory !== directory
    ) {
      return;
    }

    if (parsed.type === "taskUpdated") {
      const record = ensureRecord(sessionKey, directory ?? existing?.directory ?? "");
      const updated = parsed.data.task;
      record.pendingEvents?.set(updated.id, updated);
      const exists = record.tasks.some((item) => item.id === updated.id);
      record.tasks = sortTasks(
        exists ? record.tasks.map((item) => (item.id === updated.id ? updated : item)) : [...record.tasks, updated],
      );
      notifyTasks();
      return;
    }

    if (parsed.type === "taskRemoved") {
      const taskId = parsed.data.taskId;
      if (existing !== undefined) {
        existing.pendingEvents?.set(taskId, null);
        const next = existing.tasks.filter((item) => item.id !== taskId);
        if (next.length !== existing.tasks.length) existing.tasks = next;
      }
      if (selectedBySession.get(sessionKey) === taskId) selectedBySession.set(sessionKey, null);
      if (activeTimeline !== null && activeTimeline.sessionKey === sessionKey && activeTimeline.taskId === taskId) {
        teardownTimeline();
      }
      notifyTasks();
      return;
    }

    const patch = parsed.data;
    const tl = activeTimeline;
    if (tl === null || tl.sessionKey !== sessionKey || tl.taskId !== patch.taskId) return;
    if (directory !== undefined && tl.directory !== "" && tl.directory !== directory) return;

    if (tl.status === "loading") {
      tl.buffered.push(patch);
      return;
    }
    if (tl.status !== "ready" || tl.state === null) return;

    const applied = applyPatch(tl.state, patch);
    if (applied.resync) {
      scheduleTimelineResync(tl);
      return;
    }
    if (applied.state === tl.state) return;

    if (applied.epochChanged) {
      resources.clear();
      tl.expanded.clear();
      tl.itemVer.clear();
      tl.scroll = emptyScroll(tl.scroll.jump);
    }
    tl.state = applied.state;
    for (const seq of applied.changedSeqs) tl.itemVer.set(seq, (tl.itemVer.get(seq) ?? 0) + 1);
    notifyTimeline();
  }

  // Subscriptions & lifecycle -----------------------------------------------------------------------

  const connections: Connection[] = [
    Sessions.RoutedChanged.Connect((session) => {
      attachRouted(session, false, true);
      notifyTasks();
    }),
    Server.Connected.Connect((up) => handleServerReadinessChange(up)),
    Servers.Changed.Connect(() => handleServerReadinessChange()),
    Server.OnEvent<AcpEventData<"taskUpdated">>("rpc.acp.taskUpdated").Connect((event) => {
      const parsed = parseAcpEvent("taskUpdated", event);
      if (parsed !== undefined) handleAcpEvent(parsed, event.serverId);
    }),
    Server.OnEvent<AcpEventData<"taskRemoved">>("rpc.acp.taskRemoved").Connect((event) => {
      const parsed = parseAcpEvent("taskRemoved", event);
      if (parsed !== undefined) handleAcpEvent(parsed, event.serverId);
    }),
    Server.OnEvent<AcpEventData<"timelinePatch">>("rpc.acp.timelinePatch").Connect((event) => {
      const parsed = parseAcpEvent("timelinePatch", event);
      if (parsed !== undefined) handleAcpEvent(parsed, event.serverId);
    }),
  ];

  for (const s of Servers.List()) {
    const status = serverStatus(s.key);
    lastServerReady.set(s.key, status.connected && status.compatible);
  }
  attachRouted(Sessions.Routed());

  ctx.Disposing.Connect(() => {
    for (const conn of connections) conn.Disconnect();
    teardownTimeline();
    resources.dispose();
  });

  function selectTask(sessionKey: string, taskId: string): void {
    if (selectedBySession.get(sessionKey) === taskId) return;
    selectedBySession.set(sessionKey, taskId);
    if (activeTimeline !== null && (activeTimeline.sessionKey !== sessionKey || activeTimeline.taskId !== taskId)) {
      teardownTimeline();
    }
    notifyTasks();
  }

  function clearSelectedTask(sessionKey: string): void {
    const hadSelected = selectedBySession.get(sessionKey) != null;
    if (hadSelected) selectedBySession.set(sessionKey, null);
    if (activeTimeline !== null && activeTimeline.sessionKey === sessionKey) teardownTimeline();
    if (hadSelected) notifyTasks();
  }

  return {
    resources,
    tasksVersion: () => tasksChanged.Version(),
    timelineVersion: () => timelineChanged.Version(),
    resolveSession,
    serverStatus,
    allTasks: (sessionKey: string): readonly TaskSummary[] => sessions.get(sessionKey)?.tasks ?? EMPTY_TASKS,
    runningTasks: (sessionKey: string): readonly TaskSummary[] => {
      const list = sessions.get(sessionKey)?.tasks;
      return list === undefined || list.length === 0 ? EMPTY_TASKS : list.filter((t) => isTaskActive(t.status));
    },
    getTask: (sessionKey: string, taskId: string): TaskSummary | undefined =>
      sessions.get(sessionKey)?.tasks.find((t) => t.id === taskId),
    isLoading: (sessionKey: string): boolean => sessions.get(sessionKey)?.pendingEvents !== undefined,
    isLoaded: (sessionKey: string): boolean => sessions.get(sessionKey)?.loaded === true,
    error: (sessionKey: string): TaskListError | undefined => sessions.get(sessionKey)?.error,
    isStopping: (sessionKey: string, taskId: string): boolean => stoppingTasks.has(stopKeyOf(sessionKey, taskId)),
    selectedTaskId: (sessionKey: string): string | null => selectedBySession.get(sessionKey) ?? null,
    selectTask,
    clearSelectedTask,
    openTask: (sessionId: string, taskId: string): void => {
      const target = resolveSession(sessionId);
      if (target !== null) selectTask(target.key, taskId);
      Layout.OpenPanel(ACP_PANEL_ID, { sessionId });
    },
    openTaskList: (sessionId: string): void => {
      const target = resolveSession(sessionId);
      if (target !== null) clearSelectedTask(target.key);
      Layout.OpenPanel(ACP_PANEL_ID, { sessionId });
    },
    needsSessionLoad,
    ensureSessionLoaded: (target: SessionTarget): void => {
      if (needsSessionLoad(target)) void fetchSessionTasks(target);
    },
    refresh: fetchSessionTasks,
    stopTask,
    getTimeline,
    retryTimeline,
    teardownTimeline,
    timelineScroll,
    noteTimelineScroll,
    jumpTimelineToBottom,
    bumpItem,
    itemVersion: (seq: number): number => activeTimeline?.itemVer.get(seq) ?? 0,
    isExpanded: (key: string, defaultValue: boolean): boolean => activeTimeline?.expanded.get(key) ?? defaultValue,
    toggleExpanded: (seq: number, key: string, defaultValue: boolean): void => {
      if (activeTimeline === null) return;
      activeTimeline.expanded.set(key, !(activeTimeline.expanded.get(key) ?? defaultValue));
      bumpItem(seq);
    },
    saveHotState: (): AcpHotState => {
      const selected: Record<string, string> = {};
      let count = 0;
      for (const [k, v] of selectedBySession) {
        if (count >= MAX_HOT_SELECTED) break;
        if (isSafeHotString(k) && isSafeHotString(v)) {
          selected[k] = v;
          count += 1;
        }
      }
      return { selectedBySession: selected };
    },
    loadHotState: (raw: unknown): void => {
      if (task.signal.aborted || typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
      const map = (raw as Record<string, unknown>).selectedBySession;
      if (typeof map !== "object" || map === null || Array.isArray(map)) return;
      let restored = 0;
      for (const k of Object.keys(map)) {
        if (restored >= MAX_HOT_SELECTED) break;
        const v = (map as Record<string, unknown>)[k];
        if (isSafeHotString(k) && isSafeHotString(v)) {
          selectedBySession.set(k, v);
          restored += 1;
        }
      }
      if (restored > 0) notifyTasks();
    },
  };
}
