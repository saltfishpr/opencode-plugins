import { createAudioPlayer, type AudioPlayer } from "../resources/audio";
import { createDiffCache, type DiffCache } from "../resources/diff";
import { createImageCache, type ImageCache } from "../resources/image";
import { rpcGetTaskTimeline, rpcListTasks, rpcStopTask } from "../rpc/client";
import { parseAcpEvent } from "../rpc/events";
import type { SessionTarget, TaskListError, TaskStatus, TaskSummary, TimelineRecord, TimelineStateDto } from "../types";
import { parseHotState, serializeHotState, type AcpHotState } from "./hot-state";
import { extractSessionKey, makeSessionKey, makeTaskKey } from "./scope-keys";
import { applyTimelinePatch, createEmptyTimelineState, mergeTimelineHistory } from "./timeline-reducer";

export function isTaskActive(status: TaskStatus): boolean {
  return status === "running" || status === "waiting_permission";
}

function sortTasks(tasks: readonly TaskSummary[]): TaskSummary[] {
  return [...tasks].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.id.localeCompare(b.id);
  });
}

export const ACP_PANEL_ID = "acp";

interface SessionTasksRecord {
  directory: string;
  tasks: TaskSummary[];
  loaded: boolean;
  error: TaskListError | undefined;
  pendingEvents?: Map<string, TaskSummary | null>;
}

const EMPTY_TASKS: readonly TaskSummary[] = [];

export interface AcpState {
  readonly diffs: DiffCache;
  readonly images: ImageCache;
  readonly audio: AudioPlayer;
  saveHotState(): AcpHotState;
  loadHotState(raw: unknown): raw is Record<string, unknown>;
  version(): number;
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
  getTimeline(target: SessionTarget, taskId: string): TimelineRecord;
  retryTimeline(target: SessionTarget, taskId: string): void;
  isExpanded(key: string, defaultValue: boolean): boolean;
  expandedSignatureForPrefix(prefix: string): string;
  toggleExpanded(key: string, defaultValue: boolean): void;
}

export function createAcpState(ctx: WindowContext): AcpState {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");

  const changed = ctx.CreateSignal<[]>();
  const diffs = createDiffCache(ctx);
  const images = createImageCache(ctx);
  const audio = createAudioPlayer(ctx, notify);

  function clearScopedResources(matchesScope: (scope: string) => boolean): void {
    diffs.clearByScope(matchesScope);
    images.clearByScope(matchesScope);
    audio.clearByScope(matchesScope);
  }

  const sessions = new Map<string, SessionTasksRecord>();
  const timelines = new Map<string, TimelineRecord>();
  const selectedBySession = new Map<string, string | null>();
  const stoppingTasks = new Set<string>();
  const expandedState = new Map<string, boolean>();
  const lastServerReady = new Map<string, boolean>();

  function notify(): void {
    if (!task.signal.aborted) {
      changed.Fire();
    }
  }

  function currentServerKey(): string {
    return Servers.Current() ?? Servers.List().find((s) => s.isLocal)?.key ?? Servers.List()[0]?.key ?? "local";
  }

  function serverStatus(serverId: string): { connected: boolean; compatible: boolean } {
    const info = Servers.List().find((s) => s.key === serverId);
    const health = Servers.Health(serverId);
    if (info === undefined) {
      return { connected: Server.IsLive(), compatible: true };
    }
    const incompatible = info.state === "incompatible" || health?.incompatible === true;
    const connected = info.state === "ready" && health?.healthy !== false && !incompatible;
    return { connected, compatible: !incompatible };
  }

  function resolveSession(sessionId: string, directoryHint?: string): SessionTarget | null {
    if (!sessionId) return null;
    const info = Sessions.Get(sessionId) ?? (Sessions.Routed()?.id === sessionId ? Sessions.Routed() : null);
    const serverId = info?.serverId || currentServerKey();
    const directory = info?.directory || directoryHint || "";
    if (!directory) return null;
    return {
      serverId,
      sessionId,
      directory,
      key: makeSessionKey(serverId, sessionId),
    };
  }

  function ensureRecord(sessionKey: string, directory: string): SessionTasksRecord {
    let record = sessions.get(sessionKey);
    if (record === undefined) {
      record = {
        directory,
        tasks: [],
        loaded: false,
        error: undefined,
      };
      sessions.set(sessionKey, record);
    } else if (directory !== "" && record.directory !== directory) {
      record.directory = directory;
    }
    return record;
  }

  function trackedSessionKeys(): Set<string> {
    const keep = new Set<string>();
    const routed = Sessions.Routed();
    if (routed != null && routed.id !== "") {
      keep.add(makeSessionKey(routed.serverId || currentServerKey(), routed.id));
    }
    for (const s of Sessions.Open()) {
      if (s.id !== "") {
        keep.add(makeSessionKey(s.serverId || currentServerKey(), s.id));
      }
    }
    return keep;
  }

  function upsertTask(sessionKey: string, directory: string, task: TaskSummary): void {
    const record = ensureRecord(sessionKey, directory);
    record.pendingEvents?.set(task.id, task);
    const existingIdx = record.tasks.findIndex((item) => item.id === task.id);
    const next =
      existingIdx >= 0 ? record.tasks.map((item) => (item.id === task.id ? task : item)) : [...record.tasks, task];
    record.tasks = sortTasks(next);
    notify();
  }

  function removeTask(sessionKey: string, taskId: string): void {
    const record = sessions.get(sessionKey);
    if (record !== undefined) {
      record.pendingEvents?.set(taskId, null);
      const next = record.tasks.filter((item) => item.id !== taskId);
      if (next.length !== record.tasks.length) {
        record.tasks = next;
      }
    }
    if (selectedBySession.get(sessionKey) === taskId) {
      selectedBySession.set(sessionKey, null);
    }
    const taskScope = makeTaskKey(sessionKey, taskId);
    timelines.delete(taskScope);
    clearTaskPresentation(taskScope);
    notify();
  }

  function clearTaskPresentation(taskScope: string): void {
    const taskScopePrefix = `${taskScope}\n`;
    for (const expKey of expandedState.keys()) {
      if (expKey.startsWith(taskScopePrefix)) {
        expandedState.delete(expKey);
      }
    }
    clearScopedResources((scope) => scope === taskScope);
  }

  async function fetchSessionTasks(target: SessionTarget): Promise<void> {
    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) return;

    const record = ensureRecord(target.key, target.directory);
    const events = new Map<string, TaskSummary | null>();
    record.pendingEvents = events;
    record.error = undefined;
    notify();

    const isCancelled = () => task.signal.aborted || sessions.get(target.key)?.pendingEvents !== events;
    const result = await rpcListTasks(
      Server,
      { sessionId: target.sessionId },
      {
        server: target.serverId,
        directory: target.directory,
        isCancelled,
      },
    );

    if (isCancelled()) return;
    record.pendingEvents = undefined;

    if (!result.ok) {
      record.error =
        result.type === "rpc.unavailable" || result.type === "rpc.method_not_found" || result.status === 404
          ? "unavailable"
          : "loadFailed";
      notify();
      return;
    }

    const byId = new Map(result.output.tasks.map((item) => [item.id, item] as const));
    for (const [id, liveTask] of events) {
      if (liveTask === null) {
        byId.delete(id);
      } else if (liveTask.updatedAt >= (byId.get(id)?.updatedAt ?? -Infinity)) {
        byId.set(id, liveTask);
      }
    }
    record.tasks = sortTasks([...byId.values()]);
    record.loaded = true;
    record.error = undefined;
    notify();
  }

  function needsSessionLoad(target: SessionTarget): boolean {
    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) return false;
    const existing = sessions.get(target.key);
    if (
      existing !== undefined &&
      existing.directory === target.directory &&
      (existing.loaded || existing.pendingEvents !== undefined || existing.error !== undefined)
    ) {
      return false;
    }
    return true;
  }

  function ensureSessionLoaded(target: SessionTarget): void {
    if (!needsSessionLoad(target)) return;
    void fetchSessionTasks(target);
  }

  function setTimelineState(record: TimelineRecord, next: TimelineStateDto): void {
    const previousEpoch = record.state.epoch;
    record.state = next;
    if (previousEpoch !== null && previousEpoch !== next.epoch) {
      clearTaskPresentation(makeTaskKey(record.sessionKey, record.taskId));
    }
  }

  async function fetchTimeline(
    target: SessionTarget,
    record: TimelineRecord,
    options?: { readonly clearBuffered?: boolean },
  ): Promise<void> {
    const gen = ++record.fetchGen;
    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) {
      record.bufferedPatches = [];
      record.historyState = "error";
      record.historyError = undefined;
      notify();
      return;
    }

    const shouldNotifyLoading = record.historyState !== "loading" || record.historyError !== undefined;
    record.directory = target.directory;
    record.historyState = "loading";
    record.historyError = undefined;
    record.notFound = false;
    if (options?.clearBuffered !== false) {
      record.bufferedPatches = [];
    }
    if (shouldNotifyLoading) {
      notify();
    }

    const key = makeTaskKey(target.key, record.taskId);
    const isCancelled = () => task.signal.aborted || record.fetchGen !== gen || timelines.get(key) !== record;
    const result = await rpcGetTaskTimeline(
      Server,
      { sessionId: target.sessionId, taskId: record.taskId },
      {
        server: target.serverId,
        directory: target.directory,
        isCancelled,
      },
    );

    if (isCancelled()) return;
    const patches = record.bufferedPatches;
    record.bufferedPatches = [];

    if (!result.ok) {
      record.historyState = "error";
      record.historyError = result.message;
      notify();
      return;
    }

    if (result.output.task !== null) {
      record.fetchedTask = result.output.task;
    }

    if (result.output.timeline !== null) {
      setTimelineState(record, mergeTimelineHistory(result.output.timeline, patches));
      record.historyState = "ready";
      record.historyError = undefined;
      record.notFound = false;
      notify();
      return;
    }

    record.notFound = result.output.task === null;
    record.historyError = result.output.error;
    record.historyState = "error";
    notify();
  }

  function getTimeline(target: SessionTarget, taskId: string): TimelineRecord {
    const key = makeTaskKey(target.key, taskId);
    let record = timelines.get(key);
    if (record === undefined) {
      record = {
        taskId,
        sessionKey: target.key,
        directory: target.directory,
        state: createEmptyTimelineState(taskId),
        fetchedTask: undefined,
        historyState: "loading",
        historyError: undefined,
        notFound: false,
        bufferedPatches: [],
        fetchGen: 0,
      };
      timelines.set(key, record);
      const created = record;
      const expectedGen = created.fetchGen;
      task.defer(() => {
        if (!task.signal.aborted && timelines.get(key) === created && created.fetchGen === expectedGen) {
          void fetchTimeline(target, created, { clearBuffered: false });
        }
      });
    } else if (record.directory !== target.directory) {
      record.directory = target.directory;
      record.historyState = "loading";
      record.historyError = undefined;
      record.notFound = false;
      record.bufferedPatches = [];
      const expectedGen = ++record.fetchGen;
      const existing = record;
      task.defer(() => {
        if (!task.signal.aborted && timelines.get(key) === existing && existing.fetchGen === expectedGen) {
          void fetchTimeline(target, existing, { clearBuffered: false });
        }
      });
    }
    return record;
  }

  function retryTimeline(target: SessionTarget, taskId: string): void {
    const key = makeTaskKey(target.key, taskId);
    const record = timelines.get(key);
    if (record === undefined) {
      getTimeline(target, taskId);
      return;
    }
    void fetchTimeline(target, record, { clearBuffered: true });
  }

  function pruneClosedSessions(): void {
    const keep = trackedSessionKeys();
    for (const key of [...sessions.keys()]) {
      if (!keep.has(key)) {
        sessions.delete(key);
      }
    }
    for (const key of [...selectedBySession.keys()]) {
      if (!keep.has(key)) {
        selectedBySession.delete(key);
      }
    }
    for (const tlKey of [...timelines.keys()]) {
      const sk = extractSessionKey(tlKey);
      if (sk !== null && !keep.has(sk)) {
        timelines.delete(tlKey);
      }
    }
    for (const expKey of [...expandedState.keys()]) {
      const sk = extractSessionKey(expKey);
      if (sk !== null && !keep.has(sk)) {
        expandedState.delete(expKey);
      }
    }
    clearScopedResources((scope) => {
      const sk = extractSessionKey(scope);
      return sk !== null && !keep.has(sk);
    });
  }

  function invalidateNonRoutedSessions(serverId: string, keepSessionKey: string | null): void {
    const serverPrefix = `${serverId}\n`;
    for (const [sessionKey, record] of sessions) {
      if (!sessionKey.startsWith(serverPrefix)) continue;
      if (sessionKey === keepSessionKey) continue;
      record.loaded = false;
      record.pendingEvents = undefined;
      record.error = undefined;
    }
  }

  function invalidateUnselectedTimelines(serverId: string, keepTimelineKey: string | null): void {
    const serverPrefix = `${serverId}\n`;
    for (const tlKey of timelines.keys()) {
      if (!tlKey.startsWith(serverPrefix)) continue;
      if (tlKey === keepTimelineKey) continue;
      timelines.delete(tlKey);
      clearTaskPresentation(tlKey);
    }
  }

  function handleServerReadinessChange(connectedEvent?: boolean): void {
    const routed = Sessions.Routed();
    const activeServerId = routed?.serverId || currentServerKey();

    if (connectedEvent === false) {
      lastServerReady.set(activeServerId, false);
      notify();
      return;
    }

    const serverIds = new Set<string>([activeServerId]);
    for (const s of Servers.List()) {
      serverIds.add(s.key);
    }

    const routedKey =
      routed != null && routed.id !== "" && routed.directory !== "" ? makeSessionKey(activeServerId, routed.id) : null;
    const routedSelectedTaskId = routedKey !== null ? (selectedBySession.get(routedKey) ?? null) : null;
    const routedSelectedTlKey =
      routedKey !== null && routedSelectedTaskId !== null ? makeTaskKey(routedKey, routedSelectedTaskId) : null;

    let routedRecovered = false;
    for (const serverId of serverIds) {
      const wasReady = lastServerReady.get(serverId);
      const status = serverStatus(serverId);
      const nowReady = status.connected && status.compatible;
      lastServerReady.set(serverId, nowReady);

      if (wasReady === false && nowReady) {
        invalidateNonRoutedSessions(serverId, serverId === activeServerId ? routedKey : null);
        invalidateUnselectedTimelines(serverId, serverId === activeServerId ? routedSelectedTlKey : null);
        if (serverId === activeServerId) {
          routedRecovered = true;
        }
      }
    }

    attachRouted(routed, { forceReload: routedRecovered, retryError: true });
    notify();
  }

  function attachRouted(
    session: Session | null | undefined,
    options?: { readonly forceReload?: boolean; readonly retryError?: boolean },
  ): void {
    pruneClosedSessions();
    if (session == null || session.id === "" || session.directory === "") return;
    const serverId = session.serverId || currentServerKey();
    const status = serverStatus(serverId);
    const ready = status.connected && status.compatible;
    lastServerReady.set(serverId, ready);
    if (!ready) return;

    const target: SessionTarget = {
      serverId,
      sessionId: session.id,
      directory: session.directory,
      key: makeSessionKey(serverId, session.id),
    };
    const existing = sessions.get(target.key);
    const dirChanged = existing !== undefined && existing.directory !== target.directory;
    const shouldFetchTasks =
      options?.forceReload === true ||
      existing === undefined ||
      dirChanged ||
      (!existing.loaded &&
        existing.pendingEvents === undefined &&
        (options?.retryError === true || existing.error === undefined));
    if (shouldFetchTasks) {
      void fetchSessionTasks(target);
    }

    const selectedId = selectedBySession.get(target.key);
    if (selectedId != null) {
      const tl = timelines.get(makeTaskKey(target.key, selectedId));
      if (
        tl !== undefined &&
        (options?.forceReload === true ||
          tl.directory !== target.directory ||
          (tl.historyState === "error" && !tl.notFound && (options?.retryError === true || dirChanged)))
      ) {
        void fetchTimeline(target, tl, { clearBuffered: true });
      }
    }
  }

  Sessions.RoutedChanged.Connect((session) => {
    attachRouted(session, { retryError: true });
    notify();
  });

  Server.Connected.Connect((up) => {
    handleServerReadinessChange(up);
  });

  Servers.Changed.Connect(() => {
    handleServerReadinessChange();
  });

  Server.OnEvent("rpc.acp.", { server: "*" }).Connect((event) => {
    if (task.signal.aborted) return;
    const parsed = parseAcpEvent(event);
    if (parsed === undefined) return;

    const serverId = typeof event.serverId === "string" && event.serverId !== "" ? event.serverId : currentServerKey();
    const { directory } = parsed;
    const opencodeSessionId = parsed.data.opencodeSessionId;
    if (opencodeSessionId === "") return;

    const sessionKey = makeSessionKey(serverId, opencodeSessionId);
    if (!trackedSessionKeys().has(sessionKey)) return;

    const existingRecord = sessions.get(sessionKey);
    if (
      existingRecord !== undefined &&
      directory !== undefined &&
      existingRecord.directory !== "" &&
      existingRecord.directory !== directory
    ) {
      return;
    }

    if (parsed.type === "taskUpdated") {
      upsertTask(sessionKey, directory ?? existingRecord?.directory ?? "", parsed.data.task);
      return;
    }

    if (parsed.type === "taskRemoved") {
      removeTask(sessionKey, parsed.data.taskId);
      return;
    }

    const patch = parsed.data;
    const tlKey = makeTaskKey(sessionKey, patch.taskId);
    const record = timelines.get(tlKey);
    if (record === undefined) return;
    if (directory !== undefined && record.directory !== "" && record.directory !== directory) return;
    if (record.historyState === "loading") {
      record.bufferedPatches.push(patch);
    }
    setTimelineState(record, applyTimelinePatch(record.state, patch));
    notify();
  });

  // Seed initial readiness for listed servers and sync the currently routed session.
  for (const s of Servers.List()) {
    const status = serverStatus(s.key);
    lastServerReady.set(s.key, status.connected && status.compatible);
  }
  attachRouted(Sessions.Routed());

  function expandedSignatureForPrefix(prefix: string): string {
    const parts: string[] = [];
    for (const [key, value] of expandedState) {
      if (!key.startsWith(prefix)) continue;
      parts.push(`${key.slice(prefix.length)}=${value ? 1 : 0}`);
    }
    return parts.join(",");
  }

  ctx.Disposing.Connect(() => {
    diffs.dispose();
    images.dispose();
    audio.dispose();
  });

  async function stopTask(target: SessionTarget, taskId: string): Promise<boolean> {
    const key = makeTaskKey(target.key, taskId);
    if (stoppingTasks.has(key)) return false;

    const status = serverStatus(target.serverId);
    if (!status.connected || !status.compatible) {
      Toast.Error(I18n.T("tasks.stopFailed"));
      return false;
    }

    stoppingTasks.add(key);
    notify();
    try {
      const result = await rpcStopTask(
        Server,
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
      notify();
    }
  }

  return {
    diffs,
    images,
    audio,
    saveHotState: () => serializeHotState(selectedBySession, expandedState),
    loadHotState(raw): raw is Record<string, unknown> {
      if (task.signal.aborted) return false;
      const restored = parseHotState(raw);
      if (restored === undefined) return false;
      for (const [key, taskId] of restored.selectedBySession) selectedBySession.set(key, taskId);
      for (const [key, value] of restored.expandedState) expandedState.set(key, value);
      if (restored.selectedBySession.size > 0 || restored.expandedState.size > 0) notify();
      return true;
    },
    version: () => changed.Version(),
    resolveSession,
    serverStatus,
    allTasks: (sessionKey) => sessions.get(sessionKey)?.tasks ?? EMPTY_TASKS,
    runningTasks: (sessionKey) => {
      const list = sessions.get(sessionKey)?.tasks;
      if (list === undefined || list.length === 0) return EMPTY_TASKS;
      return list.filter((t) => isTaskActive(t.status));
    },
    getTask: (sessionKey, taskId) => sessions.get(sessionKey)?.tasks.find((t) => t.id === taskId),
    isLoading: (sessionKey) => sessions.get(sessionKey)?.pendingEvents !== undefined,
    isLoaded: (sessionKey) => sessions.get(sessionKey)?.loaded === true,
    error: (sessionKey) => sessions.get(sessionKey)?.error,
    isStopping: (sessionKey, taskId) => stoppingTasks.has(makeTaskKey(sessionKey, taskId)),
    selectedTaskId: (sessionKey) => selectedBySession.get(sessionKey) ?? null,
    selectTask: (sessionKey, taskId) => {
      if (selectedBySession.get(sessionKey) === taskId) return;
      selectedBySession.set(sessionKey, taskId);
      audio.stopAudio();
      notify();
    },
    clearSelectedTask: (sessionKey) => {
      if (selectedBySession.get(sessionKey) == null) return;
      selectedBySession.set(sessionKey, null);
      audio.stopAudio();
      notify();
    },
    openTask: (sessionId, taskId) => {
      const target = resolveSession(sessionId);
      if (target !== null) {
        if (selectedBySession.get(target.key) !== taskId) {
          selectedBySession.set(target.key, taskId);
          audio.stopAudio();
          notify();
        }
      }
      Layout.OpenPanel(ACP_PANEL_ID, { sessionId });
    },
    openTaskList: (sessionId) => {
      const target = resolveSession(sessionId);
      if (target !== null) {
        if (selectedBySession.get(target.key) != null) {
          selectedBySession.set(target.key, null);
          audio.stopAudio();
          notify();
        }
      }
      Layout.OpenPanel(ACP_PANEL_ID, { sessionId });
    },
    needsSessionLoad,
    ensureSessionLoaded,
    refresh: fetchSessionTasks,
    stopTask,
    getTimeline,
    retryTimeline,
    isExpanded: (key, defaultValue) => expandedState.get(key) ?? defaultValue,
    expandedSignatureForPrefix,
    toggleExpanded: (key, defaultValue) => {
      const current = expandedState.get(key) ?? defaultValue;
      expandedState.set(key, !current);
      notify();
    },
  };
}
