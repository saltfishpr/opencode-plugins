import type { Plugin } from "@opencode/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { randomUUID } from "node:crypto";
import {
  AcpAuthRequiredError,
  AcpCancelledError,
  AcpDisposedError,
  AcpProcessExitedError,
  AcpRequestError,
  AcpSessionNotFoundError,
  AcpUnsupportedCapabilityError,
  type AcpClient,
  type AcpSession,
  type TimelineSnapshot,
} from "../acp/index.js";
import type { AgentConfig } from "../config.js";
import { logDebug, logWarn } from "../log.js";
import {
  isTaskActive,
  type AcpRpc,
  type GetTaskTimelineResult,
  type ListTasksResult,
  type StopTaskResult,
  type TaskSummary,
  type TimelineSnapshotDto,
} from "../rpc.js";
import type { AcpClientPool } from "./client-pool.js";
import { TimelinePublisher } from "./timeline-publisher.js";
import type { PermissionBridge } from "./permission-bridge.js";
import { toTaskSummary, type StoredTaskRecord, type TaskStore } from "./task-store.js";

const MAX_TITLE_LENGTH = 60;
const MAX_RESULT_CHARS = 16_000;

export interface DelegateInput {
  readonly agent?: string;
  readonly task_id?: string;
  readonly prompt: string;
  readonly title?: string;
  readonly model?: string;
  readonly thinking_level?: string;
}

export interface DelegateToolContext {
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly callID: string;
}

export interface DelegateResult {
  readonly task: TaskSummary;
  readonly isFollowUp: boolean;
}

type StopReasonKind = "none" | "manual" | "moved" | "session_deleted" | "disposed";

interface RuntimeTask {
  record: StoredTaskRecord;
  epoch: string;
  activeSession?: AcpSession;
  timelinePublisher?: TimelinePublisher;
  unregisterPermission?: () => void;
  timelineCache?: TimelineSnapshotDto;
  abortController?: AbortController;
  loadPromise?: Promise<{ readonly timeline: TimelineSnapshotDto | null; readonly error?: string }>;
  running: boolean;
  stopReason: StopReasonKind;
  pendingPermissions: number;
  sessionDeleted: boolean;
}

type RpcEvents = RpcRegistration<typeof AcpRpc>["events"];

function generateTaskId(): string {
  return `acp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function deriveTaskTitle(prompt: string): string {
  const firstLine =
    prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "ACP task";
  if (firstLine.length <= MAX_TITLE_LENGTH) {
    return firstLine;
  }
  return `${firstLine.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSessionNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  if (record._tag === "SessionNotFoundError" || record.name === "SessionNotFoundError") {
    return true;
  }
  if (typeof record.cause === "object" && record.cause !== null) {
    return isSessionNotFoundError(record.cause);
  }
  return false;
}

function isFallbackableLoadError(error: unknown): boolean {
  if (
    error instanceof AcpAuthRequiredError ||
    error instanceof AcpCancelledError ||
    error instanceof AcpDisposedError ||
    error instanceof AcpProcessExitedError ||
    error instanceof AcpSessionNotFoundError
  ) {
    return false;
  }
  if (error instanceof AcpUnsupportedCapabilityError) {
    return true;
  }
  if (error instanceof AcpRequestError) {
    // Do not fall back on auth required (-32000) or cancelled (-32800).
    return error.rpcCode !== -32000 && error.rpcCode !== -32800;
  }
  return false;
}

function toTimelineSnapshot(
  taskId: string,
  epoch: string,
  snapshot: TimelineSnapshot,
  loadedFromAgent: boolean,
): TimelineSnapshotDto {
  return {
    taskId,
    epoch,
    revision: snapshot.revision,
    currentTurn: snapshot.currentTurn,
    items: snapshot.items,
    loadedFromAgent,
  };
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function extractTurnAssistantText(snapshot: TimelineSnapshot, turn: number): string {
  const parts: string[] = [];
  for (const item of snapshot.items) {
    if (item.type === "agent_message" && item.turn >= turn) {
      const text = item.text.trim();
      if (text.length > 0) {
        parts.push(text);
      }
    }
  }
  const combined = parts.join("\n\n");
  if (combined.length <= MAX_RESULT_CHARS) {
    return combined;
  }
  return `${combined.slice(0, MAX_RESULT_CHARS)}\n\n[Output truncated. Open the ACP Tasks panel to inspect the full timeline.]`;
}

function buildBackgroundResultMessage(
  record: StoredTaskRecord,
  status: "completed" | "failed" | "cancelled",
  outputText: string,
  errorText: string | null,
  wasManualStop: boolean,
): { readonly description: string; readonly text: string } {
  const attrs = `type="acp" task_id="${escapeXmlAttr(record.id)}" agent="${escapeXmlAttr(record.agentId)}" status="${status}"`;

  if (status === "cancelled") {
    return {
      description: wasManualStop
        ? `ACP task "${record.title}" (${record.agentName}) stopped by user`
        : `ACP task "${record.title}" (${record.agentName}) cancelled`,
      text: [
        `<background-result ${attrs}>`,
        `<title>${record.title}</title>`,
        wasManualStop
          ? "<note>This background ACP task was stopped by the user.</note>"
          : "<note>This background ACP task was cancelled.</note>",
        "</background-result>",
      ].join("\n"),
    };
  }

  if (status === "failed") {
    const lines = [
      `<background-result ${attrs}>`,
      `<title>${record.title}</title>`,
      `<error>${errorText ?? "ACP task failed."}</error>`,
    ];
    if (outputText.length > 0) {
      lines.push("<partial_result>", outputText, "</partial_result>");
    }
    lines.push("</background-result>");
    return {
      description: `ACP task "${record.title}" (${record.agentName}) failed`,
      text: lines.join("\n"),
    };
  }

  const body = outputText.length > 0 ? outputText : "(No text response was produced by the ACP agent.)";
  return {
    description: `ACP task "${record.title}" (${record.agentName}) completed`,
    text: [
      `<background-result ${attrs}>`,
      `<title>${record.title}</title>`,
      "<result>",
      body,
      "</result>",
      "</background-result>",
    ].join("\n"),
  };
}

export interface TaskManagerDeps {
  readonly ctx: Plugin.Context;
  readonly pool: AcpClientPool;
  readonly permissionBridge: PermissionBridge;
  readonly store: TaskStore;
  readonly getAgent: (id: string) => Promise<AgentConfig | undefined>;
}

/**
 * Orchestrates background ACP task delegation, follow-up turns, cancellation,
 * live timeline patch streaming, and on-demand history hydration after restart.
 */
export class TaskManager {
  private readonly runtimeTasks = new Map<string, RuntimeTask>();
  private readonly deletedSessions = new Set<string>();
  private events?: RpcEvents;
  private disposed = false;

  constructor(private readonly deps: TaskManagerDeps) {}

  setEventEmitter(events: RpcEvents): void {
    this.events = events;
  }

  isTaskActiveInProcess(taskId: string): boolean {
    return this.runtimeTasks.get(taskId)?.running === true;
  }

  hasLocalSession(opencodeSessionId: string): boolean {
    for (const task of this.runtimeTasks.values()) {
      if (task.record.opencodeSessionId === opencodeSessionId) {
        return true;
      }
    }
    return false;
  }

  async listTasks(opencodeSessionId: string): Promise<ListTasksResult> {
    const records = await this.deps.store.listBySession(opencodeSessionId);
    const tasks = records.map((record) => {
      const task = this.runtimeTasks.get(record.id);
      if (task !== undefined) {
        return toTaskSummary(task.record, task.pendingPermissions);
      }
      return toTaskSummary(record, 0);
    });
    tasks.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return { tasks };
  }

  async delegate(input: DelegateInput, toolCtx: DelegateToolContext): Promise<DelegateResult> {
    if (this.disposed) {
      throw new Error("ACP location is shutting down.");
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("`prompt` must not be empty.");
    }

    const now = Date.now();

    if (input.task_id !== undefined && input.task_id.trim().length > 0) {
      const taskId = input.task_id.trim();
      const existingTask = this.runtimeTasks.get(taskId);
      const record = existingTask?.record ?? (await this.deps.store.get(toolCtx.sessionID, taskId));
      if (record === undefined || record.opencodeSessionId !== toolCtx.sessionID) {
        throw new Error(`ACP task "${taskId}" was not found in the current session.`);
      }
      if (existingTask?.running || isTaskActive(record.status)) {
        throw new Error(
          `ACP task "${taskId}" is currently running. Wait for it to finish or stop it before sending a follow-up.`,
        );
      }

      const requestedAgent = input.agent?.trim();
      if (requestedAgent && requestedAgent !== record.agentId) {
        throw new Error(`ACP task "${taskId}" belongs to agent "${record.agentId}", not "${requestedAgent}".`);
      }

      const agentConfig = await this.deps.getAgent(record.agentId);
      if (agentConfig === undefined) {
        throw new Error(`ACP agent "${record.agentId}" is no longer configured.`);
      }
      if (!agentConfig.enabled) {
        throw new Error(`ACP agent "${record.agentId}" is disabled. Enable it in ACP settings first.`);
      }

      const nextRecord: StoredTaskRecord = {
        ...record,
        agentName: agentConfig.name,
        title: input.title?.trim() || record.title,
        model: input.model?.trim() || record.model,
        thinkingLevel: input.thinking_level?.trim() || record.thinkingLevel,
        status: "running",
        error: null,
        updatedAt: now,
      };

      const task: RuntimeTask =
        existingTask ??
        ({
          record: nextRecord,
          epoch: randomUUID(),
          running: false,
          stopReason: "none",
          pendingPermissions: 0,
          sessionDeleted: false,
        } satisfies RuntimeTask);

      task.record = nextRecord;
      task.running = true;
      task.stopReason = "none";
      task.pendingPermissions = 0;
      task.sessionDeleted = false;
      task.abortController = new AbortController();
      this.runtimeTasks.set(taskId, task);

      await this.deps.store.put(task.record);
      this.emitTaskUpdated(task);

      void this.executeTurn(task, agentConfig, { ...input, prompt });

      return {
        task: toTaskSummary(task.record, 0),
        isFollowUp: true,
      };
    }

    const agentId = input.agent?.trim();
    if (!agentId) {
      throw new Error("`agent` is required when starting a new ACP task. Call `acp_agents` to list configured agents.");
    }

    const agentConfig = await this.deps.getAgent(agentId);
    if (agentConfig === undefined) {
      throw new Error(`Unknown ACP agent "${agentId}". Call \`acp_agents\` to list configured agents.`);
    }
    if (!agentConfig.enabled) {
      throw new Error(`ACP agent "${agentId}" is disabled. Enable it in ACP settings first.`);
    }

    const taskId = generateTaskId();
    const record: StoredTaskRecord = {
      id: taskId,
      opencodeSessionId: toolCtx.sessionID,
      location: this.deps.ctx.location.directory,
      agentId: agentConfig.id,
      agentName: agentConfig.name,
      acpSessionId: null,
      title: input.title?.trim() || deriveTaskTitle(prompt),
      model: input.model?.trim() || null,
      thinkingLevel: input.thinking_level?.trim() || null,
      status: "running",
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    const task: RuntimeTask = {
      record,
      epoch: randomUUID(),
      abortController: new AbortController(),
      running: true,
      stopReason: "none",
      pendingPermissions: 0,
      sessionDeleted: false,
    };
    this.runtimeTasks.set(taskId, task);

    await this.deps.store.put(record);
    this.emitTaskUpdated(task);

    void this.executeTurn(task, agentConfig, { ...input, prompt });

    return {
      task: toTaskSummary(record, 0),
      isFollowUp: false,
    };
  }

  async stopTask(opencodeSessionId: string, taskId: string): Promise<StopTaskResult> {
    const task = this.runtimeTasks.get(taskId);
    const record = task?.record ?? (await this.deps.store.get(opencodeSessionId, taskId));
    if (record === undefined || record.opencodeSessionId !== opencodeSessionId) {
      return { status: "notFound" };
    }
    if (task === undefined || !task.running || task.stopReason !== "none") {
      return { status: "notRunning" };
    }

    task.stopReason = "manual";
    task.pendingPermissions = 0;
    task.abortController?.abort();
    this.deps.permissionBridge.cancelAllForTask(taskId);

    task.record = {
      ...task.record,
      status: "cancelled",
      error: null,
      updatedAt: Date.now(),
    };
    await this.deps.store.put(task.record).catch((error: unknown) => {
      logWarn("acp", `could not persist cancelled status for task "${taskId}": ${error}`);
    });
    this.emitTaskUpdated(task);

    return { status: "ok" };
  }

  async getTaskTimeline(opencodeSessionId: string, taskId: string): Promise<GetTaskTimelineResult> {
    let task = this.runtimeTasks.get(taskId);
    const record = task?.record ?? (await this.deps.store.get(opencodeSessionId, taskId));
    if (record === undefined || record.opencodeSessionId !== opencodeSessionId) {
      return { task: null, timeline: null, error: `Task "${taskId}" was not found.` };
    }

    if (task === undefined) {
      task = {
        record,
        epoch: randomUUID(),
        running: false,
        stopReason: "none",
        pendingPermissions: 0,
        sessionDeleted: false,
      };
      this.runtimeTasks.set(taskId, task);
    }

    const activeSession = this.getUsableSession(task);
    if (activeSession !== undefined) {
      // Flush coalesced deltas before capturing the snapshot so revision boundaries stay exact.
      task.timelinePublisher?.flush();
      const snapshot = toTimelineSnapshot(record.id, task.epoch, activeSession.getTimeline(), false);
      task.timelineCache = snapshot;
      return {
        task: toTaskSummary(task.record, task.pendingPermissions),
        timeline: snapshot,
      };
    }

    if (task.timelineCache !== undefined) {
      return {
        task: toTaskSummary(task.record, task.pendingPermissions),
        timeline: task.timelineCache,
      };
    }

    if (task.loadPromise !== undefined) {
      const loaded = await task.loadPromise;
      return {
        task: toTaskSummary(task.record, task.pendingPermissions),
        timeline: loaded.timeline,
        ...(loaded.error !== undefined ? { error: loaded.error } : {}),
      };
    }

    if (task.running) {
      return {
        task: toTaskSummary(task.record, task.pendingPermissions),
        timeline: {
          taskId: record.id,
          epoch: task.epoch,
          revision: 0,
          currentTurn: 0,
          items: [],
          loadedFromAgent: false,
        },
      };
    }

    // Deduplicate concurrent on-demand session/load calls after a server restart.
    const target = task;
    const loadPromise = this.loadTimelineFromAgent(target).finally(() => {
      if (target.loadPromise === loadPromise) {
        target.loadPromise = undefined;
      }
    });
    target.loadPromise = loadPromise;

    const loaded = await loadPromise;
    return {
      task: toTaskSummary(task.record, task.pendingPermissions),
      timeline: loaded.timeline,
      ...(loaded.error !== undefined ? { error: loaded.error } : {}),
    };
  }

  async handleSessionDeleted(
    opencodeSessionId: string,
    options?: { readonly onlyCurrentLocation?: boolean },
  ): Promise<void> {
    this.deletedSessions.add(opencodeSessionId);
    this.deps.permissionBridge.cancelAllForSession(opencodeSessionId);

    for (const [taskId, task] of [...this.runtimeTasks.entries()]) {
      if (task.record.opencodeSessionId !== opencodeSessionId) continue;
      task.sessionDeleted = true;
      task.stopReason = "session_deleted";
      task.pendingPermissions = 0;
      task.abortController?.abort();
      this.detachSession(task, { closeRemote: true });
      this.runtimeTasks.delete(taskId);
    }

    const onlyLocation = options?.onlyCurrentLocation ? this.deps.ctx.location.directory : undefined;
    const deletedIds = await this.deps.store
      .deleteBySession(opencodeSessionId, onlyLocation)
      .catch((error: unknown) => {
        logWarn("acp", `could not delete task index for session "${opencodeSessionId}": ${error}`);
        return [] as string[];
      });

    for (const taskId of deletedIds) {
      this.emitTaskRemoved(opencodeSessionId, taskId);
    }
  }

  handleSessionMoved(opencodeSessionId: string, destinationDirectory: string): void {
    if (destinationDirectory === this.deps.ctx.location.directory) {
      return;
    }

    // Stop local runtime handles on the old location without deleting the shared task index
    // and without emitting a misleading "stopped by user" synthetic result.
    this.deps.permissionBridge.cancelAllForSession(opencodeSessionId);
    for (const [taskId, task] of [...this.runtimeTasks.entries()]) {
      if (task.record.opencodeSessionId !== opencodeSessionId) continue;
      if (task.running) {
        task.stopReason = "moved";
        task.abortController?.abort();
      }
      this.detachSession(task, { closeRemote: false });
      this.runtimeTasks.delete(taskId);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.deps.permissionBridge.cancelAll();

    const writes: Promise<void>[] = [];
    for (const task of this.runtimeTasks.values()) {
      const wasActive = task.running || isTaskActive(task.record.status);
      task.stopReason = "disposed";
      task.running = false;
      task.pendingPermissions = 0;
      task.abortController?.abort();
      this.detachSession(task, { closeRemote: false });

      if (wasActive && !task.sessionDeleted) {
        task.record = {
          ...task.record,
          status: "cancelled",
          updatedAt: Date.now(),
        };
        writes.push(
          this.deps.store.put(task.record).catch((error: unknown) => {
            logWarn("acp", `could not mark task "${task.record.id}" cancelled on dispose: ${error}`);
          }),
        );
      }
    }

    this.runtimeTasks.clear();
    await Promise.allSettled(writes);
  }

  private async executeTurn(task: RuntimeTask, agentConfig: AgentConfig, input: DelegateInput): Promise<void> {
    const abortController = task.abortController ?? new AbortController();
    let outcomeStatus: "completed" | "failed" | "cancelled" = "completed";
    let outcomeError: string | null = null;
    let outputText = "";
    let startTurnNumber = 1;

    try {
      if (this.shouldAbort(task, abortController.signal)) {
        outcomeStatus = "cancelled";
      } else {
        const session = await this.acquireOrRestoreSession(task, agentConfig);
        if (this.shouldAbort(task, abortController.signal)) {
          outcomeStatus = "cancelled";
        } else {
          await this.applySessionOptions(task, session, agentConfig, input);
          if (this.shouldAbort(task, abortController.signal)) {
            outcomeStatus = "cancelled";
          } else {
            startTurnNumber = session.getTimeline().currentTurn + 1;
            const response = await session.prompt(input.prompt, { signal: abortController.signal });
            task.timelinePublisher?.flush();

            if (task.stopReason !== "none" || abortController.signal.aborted || response.stopReason === "cancelled") {
              outcomeStatus = "cancelled";
            } else {
              outcomeStatus = "completed";
            }
            outputText = extractTurnAssistantText(session.getTimeline(), startTurnNumber);
          }
        }
      }
    } catch (error) {
      task.timelinePublisher?.flush();
      if (task.stopReason !== "none" || abortController.signal.aborted || error instanceof AcpCancelledError) {
        outcomeStatus = "cancelled";
        outcomeError = null;
      } else {
        outcomeStatus = "failed";
        outcomeError = formatError(error);
        logWarn(`acp:${agentConfig.id}`, `task "${task.record.id}" failed: ${outcomeError}`);
      }
      const session = this.getUsableSession(task);
      if (session !== undefined) {
        outputText = extractTurnAssistantText(session.getTimeline(), startTurnNumber);
      }
    } finally {
      this.deps.permissionBridge.cancelAllForTask(task.record.id);
      task.timelinePublisher?.flush();

      const session = this.getUsableSession(task);
      if (session !== undefined) {
        task.timelineCache = toTimelineSnapshot(task.record.id, task.epoch, session.getTimeline(), false);
      }

      const stopReason = task.stopReason;
      task.running = false;
      task.abortController = undefined;
      task.pendingPermissions = 0;

      if (!this.isSessionDeleted(task) && stopReason !== "session_deleted") {
        task.record = {
          ...task.record,
          status: outcomeStatus,
          error: outcomeError,
          updatedAt: Date.now(),
        };
        await this.deps.store.put(task.record).catch((error: unknown) => {
          logWarn("acp", `could not persist final state for task "${task.record.id}": ${error}`);
        });

        if (stopReason !== "moved" && stopReason !== "disposed") {
          this.emitTaskUpdated(task);
          if (!this.disposed) {
            await this.injectBackgroundResult(task, outcomeStatus, outputText, outcomeError, stopReason === "manual");
          }
        }
      }
    }
  }

  private async acquireOrRestoreSession(task: RuntimeTask, agentConfig: AgentConfig): Promise<AcpSession> {
    const existing = this.getUsableSession(task);
    if (existing !== undefined) {
      return existing;
    }

    const acpSessionId = task.record.acpSessionId;
    if (acpSessionId !== null) {
      // If a concurrent getTaskTimeline is already hydrating this session, wait for it first.
      if (task.loadPromise !== undefined) {
        await task.loadPromise.catch(() => {});
        const hydrated = this.getUsableSession(task);
        if (hydrated !== undefined) {
          return hydrated;
        }
      }

      // Synchronously publish `task.loadPromise` before any await (including `acquireClient`)
      // so concurrent `getTaskTimeline` calls wait for full history restoration instead of returning [].
      let restoredSession: AcpSession | undefined;
      let restoreError: unknown;
      const restorePromise: Promise<{
        readonly timeline: TimelineSnapshotDto | null;
        readonly error?: string;
      }> = (async () => {
        try {
          const client = await this.deps.pool.acquireClient(agentConfig);
          const liveOnClient = client.getSession(acpSessionId);
          if (liveOnClient !== undefined && liveOnClient.getSnapshot().lifecycle === "active") {
            restoredSession = liveOnClient;
            this.attachSession(task, liveOnClient, false, true);
            const snapshot = toTimelineSnapshot(task.record.id, task.epoch, liveOnClient.getTimeline(), false);
            task.timelineCache = snapshot;
            return { timeline: snapshot };
          }

          const restored = await this.restoreSession(client, agentConfig, acpSessionId);
          restoredSession = restored.session;
          this.attachSession(task, restored.session, restored.loadedHistory, true);
          const snapshot = toTimelineSnapshot(
            task.record.id,
            task.epoch,
            restored.session.getTimeline(),
            restored.loadedHistory,
          );
          task.timelineCache = snapshot;
          return { timeline: snapshot };
        } catch (error: unknown) {
          restoreError = error;
          return { timeline: null, error: formatError(error) };
        }
      })().finally(() => {
        if (task.loadPromise === restorePromise) {
          task.loadPromise = undefined;
        }
      });
      task.loadPromise = restorePromise;

      await restorePromise;
      if (restoreError !== undefined) {
        throw restoreError;
      }
      if (restoredSession === undefined) {
        throw new Error(`Could not restore ACP session "${acpSessionId}".`);
      }
      return restoredSession;
    }

    const client = await this.deps.pool.acquireClient(agentConfig);
    const session = await client.newSession({ cwd: this.deps.ctx.location.directory });
    task.record = {
      ...task.record,
      acpSessionId: session.sessionId,
      updatedAt: Date.now(),
    };
    this.attachSession(task, session, false, false);

    if (!this.isSessionDeleted(task)) {
      await this.deps.store.put(task.record).catch((error: unknown) => {
        logWarn("acp", `could not persist acpSessionId for task "${task.record.id}": ${error}`);
      });
      this.emitTaskUpdated(task);
    }

    if (session.experimental !== null && task.record.title.length > 0) {
      void session.experimental.setTitle(task.record.title).catch((error: unknown) => {
        logDebug(`acp:${agentConfig.id}`, `could not set session title: ${error}`);
      });
    }

    return session;
  }

  private async restoreSession(
    client: AcpClient,
    agentConfig: AgentConfig,
    acpSessionId: string,
  ): Promise<{ readonly session: AcpSession; readonly loadedHistory: boolean }> {
    const cwd = this.deps.ctx.location.directory;
    const canLoad = Boolean(client.agentCapabilities?.loadSession);
    const canResume = Boolean(client.agentCapabilities?.sessionCapabilities?.resume);

    // Prefer loadSession so full history is hydrated in memory before prompting; fall back to resumeSession.
    if (canLoad) {
      try {
        const session = await client.loadSession({ sessionId: acpSessionId, cwd });
        return { session, loadedHistory: true };
      } catch (error) {
        if (!canResume || !isFallbackableLoadError(error)) {
          throw error;
        }
        logWarn(
          `acp:${agentConfig.id}`,
          `loadSession failed for "${acpSessionId}", falling back to resumeSession: ${formatError(error)}`,
        );
      }
    }

    if (canResume) {
      const session = await client.resumeSession({ sessionId: acpSessionId, cwd });
      return { session, loadedHistory: false };
    }

    throw new Error(`ACP agent "${agentConfig.name}" does not support loading or resuming session "${acpSessionId}".`);
  }

  private async applySessionOptions(
    task: RuntimeTask,
    session: AcpSession,
    agentConfig: AgentConfig,
    input: DelegateInput,
  ): Promise<void> {
    const targetModel = input.model?.trim() || undefined;
    const targetThinking = input.thinking_level?.trim() || undefined;
    const targetMode = agentConfig.defaultMode.trim() || undefined;

    // Apply strictly in order: model -> thinking_level -> mode, sending RPC only when value differs.
    if (targetModel !== undefined && session.getSnapshot().model !== targetModel) {
      await session.setModel(targetModel);
    }
    if (targetThinking !== undefined && session.getSnapshot().thoughtLevel !== targetThinking) {
      await session.setThoughtLevel(targetThinking);
    }
    if (targetMode !== undefined && session.getSnapshot().mode !== targetMode) {
      await session.setMode(targetMode);
    }

    const finalSnapshot = session.getSnapshot();
    const resolvedModel = finalSnapshot.model ?? task.record.model;
    const resolvedThinking = finalSnapshot.thoughtLevel ?? task.record.thinkingLevel;

    if (resolvedModel !== task.record.model || resolvedThinking !== task.record.thinkingLevel) {
      task.record = {
        ...task.record,
        model: resolvedModel,
        thinkingLevel: resolvedThinking,
        updatedAt: Date.now(),
      };
      if (!this.isSessionDeleted(task)) {
        await this.deps.store.put(task.record).catch((error: unknown) => {
          logWarn("acp", `could not persist resolved options for task "${task.record.id}": ${error}`);
        });
        this.emitTaskUpdated(task);
      }
    }
  }

  private async loadTimelineFromAgent(
    task: RuntimeTask,
  ): Promise<{ readonly timeline: TimelineSnapshotDto | null; readonly error?: string }> {
    const acpSessionId = task.record.acpSessionId;
    if (acpSessionId === null) {
      return { timeline: null, error: "This task did not establish an ACP session." };
    }

    try {
      const agentConfig = await this.deps.getAgent(task.record.agentId);
      if (agentConfig === undefined) {
        return {
          timeline: null,
          error: `ACP agent "${task.record.agentName}" (${task.record.agentId}) is no longer configured.`,
        };
      }
      if (!agentConfig.enabled) {
        return {
          timeline: null,
          error: `ACP agent "${agentConfig.name}" is disabled.`,
        };
      }

      const client = await this.deps.pool.acquireClient(agentConfig);

      const live = client.getSession(acpSessionId);
      if (live !== undefined && live.getSnapshot().lifecycle === "active") {
        this.attachSession(task, live, false, true);
        const snapshot = toTimelineSnapshot(task.record.id, task.epoch, live.getTimeline(), false);
        task.timelineCache = snapshot;
        return { timeline: snapshot };
      }

      if (!client.agentCapabilities?.loadSession) {
        return {
          timeline: null,
          error: `Agent "${agentConfig.name}" does not support loading session history (session/load).`,
        };
      }

      const session = await client.loadSession({
        sessionId: acpSessionId,
        cwd: this.deps.ctx.location.directory,
      });
      this.attachSession(task, session, true, true);
      const snapshot = toTimelineSnapshot(task.record.id, task.epoch, session.getTimeline(), true);
      task.timelineCache = snapshot;
      return { timeline: snapshot };
    } catch (error) {
      return { timeline: null, error: formatError(error) };
    }
  }

  private attachSession(
    task: RuntimeTask,
    session: AcpSession,
    loadedFromAgent: boolean,
    forceRotateEpoch: boolean,
  ): void {
    if (task.activeSession === session) {
      return;
    }

    const shouldRotateEpoch =
      forceRotateEpoch || loadedFromAgent || task.activeSession !== undefined || task.timelineCache !== undefined;
    this.detachSession(task, { closeRemote: false });

    // Reuse the initial epoch on first newSession attachment so any empty snapshot
    // served while newSession was in flight merges cleanly with live patches.
    const epoch = shouldRotateEpoch ? randomUUID() : task.epoch;
    task.epoch = epoch;
    task.activeSession = session;

    task.unregisterPermission = this.deps.pool.registerPermissionHandler(session.sessionId, (request, hostCtx) =>
      this.deps.permissionBridge.requestPermission(
        {
          taskId: task.record.id,
          opencodeSessionId: task.record.opencodeSessionId,
          agentId: task.record.agentId,
          agentName: task.record.agentName,
          abortSignal: task.abortController?.signal ?? new AbortController().signal,
          onPendingChange: (delta) => this.handlePendingPermissionDelta(task, delta),
        },
        request,
        hostCtx,
      ),
    );

    task.timelinePublisher = new TimelinePublisher({
      opencodeSessionId: task.record.opencodeSessionId,
      taskId: task.record.id,
      epoch,
      session,
      emit: async (patch) => {
        if (this.disposed || this.isSessionDeleted(task) || this.events === undefined) {
          return;
        }
        await this.events.emit("timelinePatch", patch);
      },
    });

    task.timelineCache = toTimelineSnapshot(task.record.id, epoch, session.getTimeline(), loadedFromAgent);

    void session.closed.then(() => {
      if (task.activeSession !== session) return;
      task.timelinePublisher?.flush();
      task.timelineCache = toTimelineSnapshot(
        task.record.id,
        task.epoch,
        session.getTimeline(),
        task.timelineCache?.loadedFromAgent ?? false,
      );
      this.detachSession(task, { closeRemote: false });
    });
  }

  private detachSession(task: RuntimeTask, options: { readonly closeRemote: boolean }): void {
    const session = task.activeSession;
    task.activeSession = undefined;
    task.timelinePublisher?.dispose();
    task.timelinePublisher = undefined;
    task.unregisterPermission?.();
    task.unregisterPermission = undefined;

    if (options.closeRemote && session !== undefined && session.getSnapshot().canClose) {
      void session.close().catch((error: unknown) => {
        logDebug("acp", `could not close ACP session "${session.sessionId}": ${error}`);
      });
    }
  }

  private handlePendingPermissionDelta(task: RuntimeTask, delta: 1 | -1): void {
    task.pendingPermissions = Math.max(0, task.pendingPermissions + delta);
    if (!task.running || task.stopReason !== "none" || this.isSessionDeleted(task)) {
      return;
    }

    const nextStatus = task.pendingPermissions > 0 ? "waiting_permission" : "running";
    if (task.record.status !== nextStatus) {
      task.record = {
        ...task.record,
        status: nextStatus,
        updatedAt: Date.now(),
      };
      void this.deps.store.put(task.record).catch((error: unknown) => {
        logWarn("acp", `could not persist permission wait status for task "${task.record.id}": ${error}`);
      });
    }
    this.emitTaskUpdated(task);
  }

  private async injectBackgroundResult(
    task: RuntimeTask,
    status: "completed" | "failed" | "cancelled",
    outputText: string,
    errorText: string | null,
    isManualStop: boolean,
  ): Promise<void> {
    if (this.isSessionDeleted(task)) {
      return;
    }

    const message = buildBackgroundResultMessage(task.record, status, outputText, errorText, isManualStop);

    try {
      await this.deps.ctx.session.synthetic({
        sessionID: task.record.opencodeSessionId,
        text: message.text,
        description: message.description,
        delivery: "queue",
        resume: isManualStop ? false : true,
        metadata: {
          type: "acp_background_result",
          taskId: task.record.id,
          agentId: task.record.agentId,
          status,
        },
      });
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        return;
      }
      logWarn("acp", `could not queue synthetic result for task "${task.record.id}": ${formatError(error)}`);
    }
  }

  private getUsableSession(task: RuntimeTask): AcpSession | undefined {
    const session = task.activeSession;
    if (session === undefined) return undefined;
    if (session.getSnapshot().lifecycle !== "active") return undefined;
    return session;
  }

  private isSessionDeleted(task: RuntimeTask): boolean {
    return task.sessionDeleted || this.deletedSessions.has(task.record.opencodeSessionId);
  }

  private shouldAbort(task: RuntimeTask, signal: AbortSignal): boolean {
    return this.disposed || task.stopReason !== "none" || signal.aborted || this.isSessionDeleted(task);
  }

  private emitTaskUpdated(task: RuntimeTask): void {
    if (this.disposed || this.events === undefined) return;
    const summary = toTaskSummary(task.record, task.pendingPermissions);
    void this.events
      .emit("taskUpdated", {
        opencodeSessionId: task.record.opencodeSessionId,
        task: summary,
      })
      .catch((error: unknown) => {
        logWarn("acp", `could not emit taskUpdated for "${task.record.id}": ${error}`);
      });
  }

  private emitTaskRemoved(opencodeSessionId: string, taskId: string): void {
    if (this.disposed || this.events === undefined) return;
    void this.events.emit("taskRemoved", { opencodeSessionId, taskId }).catch((error: unknown) => {
      logWarn("acp", `could not emit taskRemoved for "${taskId}": ${error}`);
    });
  }
}
