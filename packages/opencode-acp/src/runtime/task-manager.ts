import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { BrowserRpc, type BrowserHttpMcpConfig } from "@saltfishpr/opencode-browser/rpc";
import { MailboxRpc, normalizeGroupName, type MailboxMcpReservation } from "@saltfishpr/opencode-mailbox/rpc";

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
  type TimelineItem,
  type TimelineSnapshot,
  type UsageSnapshot,
} from "../acp/index.js";
import type { AgentConfig } from "../config.js";
import type { SessionKind } from "../location.js";
import { logDebug, logWarn } from "../log.js";
import {
  isTaskActive,
  type AcpRpc,
  type GetTaskTimelineResult,
  type ListTasksResult,
  type StopTaskResult,
  type TaskSummary,
  type TimelineSnapshotDto,
  type UsageSummary,
} from "../rpc.js";
import type { AgentAdapterRegistry, ResolvedTimelineProjector } from "./adapters/index.js";
import type { AcpClientPool } from "./client-pool.js";
import type { PermissionBridge } from "./permission-bridge.js";
import { toTaskSummary, type StoredTaskRecord, type TaskStore } from "./task-store.js";
import { TimelinePublisher } from "./timeline-publisher.js";

const MAX_TITLE_LENGTH = 60;
const MAX_RESULT_CHARS = 16_000;
const MAX_RECENT_FINISHED_INSTRUCTIONS = 5;
const MAX_INSTRUCTION_ENTRIES = 15;
const MAX_INSTRUCTION_TITLE_LENGTH = 80;
const FORK_TASK_CONTEXT_NOTICE =
  "ACP tasks in this session: none (tasks from the parent session do not carry over to a fork; disregard any earlier ACP task list).";

export const ACP_TASKS_INSTRUCTION_KEY = "acp-tasks";

type TaskContextPending = "none" | "refresh";

interface TaskContextState {
  lastText: string | null;
  pending: TaskContextPending;
  generation: number;
  forceEmit: boolean;
  compactionRequested: boolean;
  /** Latest completed compaction message ID observed for the session; undefined until recorded, null when none has completed. */
  lastCompactionId: string | null | undefined;
}

export type DelegateMailboxOption = boolean | { readonly group: string };

export interface DelegateInput {
  readonly agent?: string;
  readonly task_id?: string;
  readonly prompt: string;
  readonly title?: string;
  readonly model?: string;
  readonly thinking_level?: string;
  readonly mailbox?: DelegateMailboxOption;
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
  readonly steered: boolean;
  readonly warning?: string;
}

type StopReasonKind = "none" | "manual" | "moved" | "session_deleted" | "disposed";

interface PendingSteer {
  prompts: string[];
  title?: string;
  model?: string;
  thinkingLevel?: string;
  agentConfig: AgentConfig;
}

interface LoadTimelineResult {
  readonly timeline: TimelineSnapshotDto | null;
  readonly error?: string;
}

interface BrowserDelegationReservation {
  readonly reservationId: string;
  readonly mcp: BrowserHttpMcpConfig;
  activatedSessionId?: string;
}

interface RuntimeTask {
  record: StoredTaskRecord;
  epoch: string;
  activeSession?: AcpSession;
  timelinePublisher?: TimelinePublisher;
  timelineProjector?: ResolvedTimelineProjector;
  unregisterUsage?: () => void;
  unregisterPermission?: () => void;
  timelineCache?: TimelineSnapshotDto;
  abortController?: AbortController;
  loadPromise?: Promise<LoadTimelineResult>;
  running: boolean;
  stopReason: StopReasonKind;
  pendingPermissions: number;
  sessionDeleted: boolean;
  pendingSteer: PendingSteer | null;
  turnSeq: number;
  mailboxReservation?: MailboxMcpReservation;
  mailboxPromptInjected?: boolean;
  mailboxActivatedSessionId?: string;
  browserReservation?: BrowserDelegationReservation;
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
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error);
}

function parseMailboxOption(
  mailbox: DelegateMailboxOption | undefined,
): { readonly enabled: true; readonly group?: string } | { readonly enabled: false } {
  if (mailbox === true) return { enabled: true };
  if (typeof mailbox === "object" && mailbox !== null) {
    return { enabled: true, group: mailbox.group };
  }
  return { enabled: false };
}

function isRpcUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  if (record.type === "rpc.unavailable") {
    return true;
  }
  if (typeof record.cause === "object" && record.cause !== null) {
    return isRpcUnavailableError(record.cause);
  }
  return false;
}

function toUsageSummary(usage: UsageSnapshot | null): UsageSummary | null {
  if (usage === null) {
    return null;
  }
  return {
    used: usage.used,
    size: usage.size,
    cost: usage.cost ? { amount: usage.cost.amount, currency: usage.cost.currency } : null,
  };
}

function usageEquals(current: UsageSummary | null | undefined, next: UsageSummary | null): boolean {
  if (current == null || next == null) {
    return current == null && next == null;
  }
  if (current.used !== next.used || current.size !== next.size) {
    return false;
  }
  if (current.cost === null || next.cost === null) {
    return current.cost === next.cost;
  }
  return current.cost.amount === next.cost.amount && current.cost.currency === next.cost.currency;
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
  timelineProjector: ResolvedTimelineProjector | undefined,
): TimelineSnapshotDto {
  const items =
    timelineProjector === undefined || timelineProjector.isNoop
      ? snapshot.items
      : snapshot.items.map((item) => timelineProjector.projectItem(item));
  return {
    taskId,
    epoch,
    revision: snapshot.revision,
    currentTurn: snapshot.currentTurn,
    items,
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
  return parts.join("\n\n");
}

async function saveOversizedResult(taskId: string, text: string): Promise<string | null> {
  const directory = join(tmpdir(), "opencode-acp");
  const path = join(directory, `acp-${taskId}-${randomUUID()}.md`);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode: 0o600 });
    return path;
  } catch (error) {
    logWarn("acp", `could not save oversized result for task "${taskId}" to a temporary file: ${formatError(error)}`);
    return null;
  }
}

/**
 * Keeps normal results inline; oversized results are left in a temporary file so the
 * synthetic notification stays small while the full text remains readable on the server.
 */
async function formatResultBody(taskId: string, outputText: string): Promise<string> {
  if (outputText.length <= MAX_RESULT_CHARS) {
    return outputText;
  }

  const preview = outputText.slice(0, MAX_RESULT_CHARS);
  const totalBytes = Buffer.byteLength(outputText, "utf8");
  const path = await saveOversizedResult(taskId, outputText);
  if (path === null) {
    return `${preview}\n\n[Output truncated: ${MAX_RESULT_CHARS} of ${outputText.length} characters (full size ${totalBytes} bytes). The full output could not be saved to a temporary file on the OpenCode Server.]`;
  }
  return `${preview}\n\n[Output truncated: ${MAX_RESULT_CHARS} of ${outputText.length} characters (full size ${totalBytes} bytes). Full UTF-8 output saved on the OpenCode Server to: ${path} — the OS may clean up this temporary file.]`;
}

function sanitizeInstructionTitle(title: string): string {
  const normalized = title.replace(/\s+/g, " ").trim() || "ACP task";
  if (normalized.length <= MAX_INSTRUCTION_TITLE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_INSTRUCTION_TITLE_LENGTH - 1).trimEnd()}…`;
}

function formatAcpTasksSnapshot(tasks: readonly TaskSummary[]): string | null {
  const active = tasks
    .filter((task) => isTaskActive(task.status))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const selectedActive = active.slice(0, MAX_INSTRUCTION_ENTRIES);

  const recentLimit = Math.min(MAX_RECENT_FINISHED_INSTRUCTIONS, MAX_INSTRUCTION_ENTRIES - selectedActive.length);
  const selectedRecent =
    recentLimit > 0
      ? tasks
          .filter((task) => !isTaskActive(task.status))
          .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
          .slice(0, recentLimit)
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      : [];

  if (selectedActive.length === 0 && selectedRecent.length === 0) {
    return null;
  }

  const lines = [
    'ACP tasks in this session (this snapshot supersedes any earlier ACP task list; active tasks send <background-result type="acp" task_id="..."> automatically when done; do not poll; pass task_id to acp_delegate to follow up or redirect an active task):',
  ];

  if (selectedActive.length > 0) {
    lines.push("Active:");
    for (const task of selectedActive) {
      const statusDetail =
        task.status === "waiting_permission" && task.pendingPermissions > 0
          ? `${task.status}, ${task.pendingPermissions} pending`
          : task.status;
      lines.push(`- ${task.id} (${task.agentId}, ${statusDetail}): ${sanitizeInstructionTitle(task.title)}`);
    }
  }

  if (selectedRecent.length > 0) {
    lines.push("Recent:");
    for (const task of selectedRecent) {
      lines.push(`- ${task.id} (${task.agentId}, ${task.status}): ${sanitizeInstructionTitle(task.title)}`);
    }
  }

  return lines.join("\n");
}

function buildBackgroundResultMessage(
  record: StoredTaskRecord,
  status: "completed" | "failed" | "cancelled",
  bodyText: string,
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
    if (bodyText.length > 0) {
      lines.push("<partial_result>", bodyText, "</partial_result>");
    }
    lines.push("</background-result>");
    return {
      description: `ACP task "${record.title}" (${record.agentName}) failed`,
      text: lines.join("\n"),
    };
  }

  const body = bodyText.length > 0 ? bodyText : "(No text response was produced by the ACP agent.)";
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
  readonly getSessionKind: (sessionID: string) => Promise<SessionKind>;
  readonly getAgent: (id: string) => Promise<AgentConfig | undefined>;
  readonly getAgents: () => Promise<readonly AgentConfig[]>;
  readonly adapters: AgentAdapterRegistry;
}

/**
 * Orchestrates background ACP task delegation, follow-up turns, cancellation,
 * live timeline patch streaming, and on-demand history hydration after restart.
 */
export class TaskManager {
  private readonly runtimeTasks = new Map<string, RuntimeTask>();
  private readonly deletedSessions = new Set<string>();
  private readonly taskContextStates = new Map<string, TaskContextState>();
  private readonly cleanedLegacyInstructionSessions = new Set<string>();
  private readonly adapters: AgentAdapterRegistry;
  private events?: RpcEvents;
  private disposed = false;

  constructor(private readonly deps: TaskManagerDeps) {
    this.adapters = deps.adapters;
  }

  setEventEmitter(events: RpcEvents): void {
    this.events = events;
  }

  isTaskActiveInProcess(taskId: string): boolean {
    return this.runtimeTasks.get(taskId)?.running === true;
  }

  async listTasks(opencodeSessionId: string): Promise<ListTasksResult> {
    const records = await this.deps.store.listBySession(opencodeSessionId);
    const tasks = this.summarizeRecords(records);
    tasks.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    if (records.length > 0) {
      const kind = await this.deps.getSessionKind(opencodeSessionId);
      if (kind === "primary" || kind === "subagent") {
        this.cleanupLegacyTaskInstructions(opencodeSessionId);
      }
    }
    return { tasks };
  }

  cleanupLegacyTaskInstructions(opencodeSessionId: string): void {
    if (
      this.disposed ||
      this.deletedSessions.has(opencodeSessionId) ||
      this.cleanedLegacyInstructionSessions.has(opencodeSessionId)
    ) {
      return;
    }
    this.cleanedLegacyInstructionSessions.add(opencodeSessionId);

    void (async () => {
      const entries = await this.deps.ctx.session.instructions.entry.list({ sessionID: opencodeSessionId });
      if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return;
      if (!entries.some((entry) => entry.key === ACP_TASKS_INSTRUCTION_KEY)) return;
      await this.deps.ctx.session.instructions.entry.remove({
        sessionID: opencodeSessionId,
        key: ACP_TASKS_INSTRUCTION_KEY,
      });
    })().catch((error: unknown) => {
      if (isSessionNotFoundError(error) || this.disposed || this.deletedSessions.has(opencodeSessionId)) return;
      this.cleanedLegacyInstructionSessions.delete(opencodeSessionId);
      logWarn(
        "acp",
        `could not remove legacy "${ACP_TASKS_INSTRUCTION_KEY}" instructions for session "${opencodeSessionId}": ${formatError(error)}`,
      );
    });
  }

  markTaskContextDirty(opencodeSessionId: string): void {
    if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return;
    let state = this.taskContextStates.get(opencodeSessionId);
    if (state === undefined) {
      state = {
        lastText: null,
        pending: "refresh",
        generation: 0,
        forceEmit: false,
        compactionRequested: false,
        lastCompactionId: undefined,
      };
      this.taskContextStates.set(opencodeSessionId, state);
    }
    state.generation += 1;
    state.pending = "refresh";
  }

  markTaskContextStale(opencodeSessionId: string): void {
    if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return;
    const state = this.taskContextStates.get(opencodeSessionId);
    if (state === undefined || state.lastText === null) return;
    state.forceEmit = true;
  }

  markCompactionRequested(opencodeSessionId: string): void {
    if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return;
    const state = this.taskContextStates.get(opencodeSessionId);
    if (state === undefined) return;
    state.compactionRequested = true;
  }

  async handleSessionForked(opencodeSessionId: string): Promise<void> {
    if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return;
    this.taskContextStates.delete(opencodeSessionId);

    try {
      await this.deps.ctx.session.synthetic({
        id: `msg_acp_fork_${opencodeSessionId}`,
        sessionID: opencodeSessionId,
        text: FORK_TASK_CONTEXT_NOTICE,
        delivery: "steer",
        resume: false,
        metadata: { source: "acp-tasks", fork: true },
      });
    } catch (error) {
      if (isSessionNotFoundError(error)) return;
      logWarn(
        "acp",
        `could not deliver fork task context notice for session "${opencodeSessionId}": ${formatError(error)}`,
      );
    }
  }

  private async readLatestCompactionId(
    opencodeSessionId: string,
  ): Promise<{ readonly known: true; readonly id: string | null } | { readonly known: false }> {
    if (typeof this.deps.ctx.session.context !== "function") {
      return { known: false };
    }
    try {
      const messages = await this.deps.ctx.session.context({ sessionID: opencodeSessionId });
      let latest: string | null = null;
      for (const message of messages) {
        if (message.type === "compaction" && message.status === "completed") {
          latest = message.id;
        }
      }
      return { known: true, id: latest };
    } catch (error) {
      logDebug("acp", `could not read compaction state for session "${opencodeSessionId}": ${formatError(error)}`);
      return { known: false };
    }
  }

  /**
   * Returns the append-only ACP task context to send with the next model step, or null when
   * the session's last emitted context is still current.
   */
  async takeTaskContextMessage(opencodeSessionId: string): Promise<string | null> {
    if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return null;

    let state = this.taskContextStates.get(opencodeSessionId);
    if (state === undefined) {
      state = {
        lastText: null,
        pending: "refresh",
        generation: 1,
        forceEmit: false,
        compactionRequested: false,
        lastCompactionId: undefined,
      };
      this.taskContextStates.set(opencodeSessionId, state);
    }

    if (state.compactionRequested) {
      const kind = await this.deps.getSessionKind(opencodeSessionId);
      if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return null;
      if (this.taskContextStates.get(opencodeSessionId) !== state) return null;

      if (kind === "unknown") {
        // Retry once the session kind lookup recovers.
        return null;
      }
      if (kind !== "primary") {
        state.compactionRequested = false;
      } else {
        const latest = await this.readLatestCompactionId(opencodeSessionId);
        if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return null;
        if (this.taskContextStates.get(opencodeSessionId) !== state) return null;
        if (!latest.known) {
          // Retry on a later step instead of dropping the compaction re-emit.
          return null;
        }
        state.compactionRequested = false;
        if (state.lastCompactionId === undefined) {
          state.lastCompactionId = latest.id;
        } else if (latest.id !== state.lastCompactionId) {
          state.lastCompactionId = latest.id;
          this.markTaskContextStale(opencodeSessionId);
        }
      }
    }

    if (state.pending === "none") {
      if (!state.forceEmit || state.lastText === null) return null;
      state.forceEmit = false;
      return state.lastText;
    }

    const previous = state.lastText;
    const generation = state.generation;

    let records: StoredTaskRecord[];
    try {
      records = await this.deps.store.listBySession(opencodeSessionId);
      if (records.length > 0 && previous === null) {
        const kind = await this.deps.getSessionKind(opencodeSessionId);
        if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return null;
        if (this.taskContextStates.get(opencodeSessionId) !== state) return null;
        if (kind === "unknown") {
          // Leave the refresh pending so a later step retries after the lookup recovers.
          state.pending = "refresh";
          return null;
        }
        if (kind !== "primary") {
          state.lastText = null;
          state.pending = state.generation === generation ? "none" : "refresh";
          return null;
        }
      }
    } catch (error) {
      logWarn("acp", `could not build ACP task context for session "${opencodeSessionId}": ${formatError(error)}`);
      return null;
    }
    if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return null;
    if (this.taskContextStates.get(opencodeSessionId) !== state) return null;

    const snapshot = formatAcpTasksSnapshot(this.summarizeRecords(records));
    if (snapshot !== null && (snapshot !== previous || state.forceEmit) && state.lastCompactionId === undefined) {
      const latest = await this.readLatestCompactionId(opencodeSessionId);
      if (this.disposed || this.deletedSessions.has(opencodeSessionId)) return null;
      if (this.taskContextStates.get(opencodeSessionId) !== state) return null;
      if (latest.known) {
        state.lastCompactionId = latest.id;
      }
    }

    const shouldEmit = snapshot !== null && (snapshot !== previous || state.forceEmit);
    state.lastText = snapshot;
    state.forceEmit = false;
    if (state.generation === generation) {
      state.pending = "none";
    }
    return shouldEmit ? snapshot : null;
  }

  private summarizeRecords(records: readonly StoredTaskRecord[]): TaskSummary[] {
    return records.map((record) => {
      const task = this.runtimeTasks.get(record.id);
      return task !== undefined ? toTaskSummary(task.record, task.pendingPermissions) : toTaskSummary(record, 0);
    });
  }

  async delegate(input: DelegateInput, toolCtx: DelegateToolContext): Promise<DelegateResult> {
    if (this.disposed) {
      throw new Error("ACP location is shutting down.");
    }
    if ((await this.deps.getSessionKind(toolCtx.sessionID)) !== "primary") {
      throw new Error("ACP tasks are available only in primary sessions.");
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
      if (existingTask?.running && existingTask.stopReason !== "none") {
        throw new Error(
          `ACP task "${taskId}" is currently stopping. Wait for it to finish stopping before sending a follow-up.`,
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
        throw new Error(`ACP agent "${record.agentId}" is disabled. Ask the user to enable it in ACP settings first.`);
      }

      if (this.disposed) {
        throw new Error("ACP location is shutting down.");
      }
      if (this.deletedSessions.has(toolCtx.sessionID)) {
        throw new Error(`ACP task "${taskId}" was not found in the current session.`);
      }

      const trimmedTitle = input.title?.trim() || undefined;
      const trimmedModel = input.model?.trim() || undefined;
      const trimmedThinking = input.thinking_level?.trim() || undefined;

      // Re-read after awaiting store/getAgent: a concurrent delegate, hard stop, or turn completion may have raced in.
      const currentTask = this.runtimeTasks.get(taskId);
      const mailboxOption = parseMailboxOption(input.mailbox);
      let warning: string | undefined;
      if (mailboxOption.enabled) {
        if (currentTask?.mailboxReservation === undefined) {
          warning = "Mailbox cannot be enabled on an existing ACP task; ignored.";
        } else if (mailboxOption.group !== undefined) {
          const normalized = normalizeGroupName(mailboxOption.group);
          if (normalized !== currentTask.mailboxReservation.group) {
            warning = "Mailbox group cannot be changed on an existing ACP task; ignored.";
          }
        }
      }
      const currentRecord = currentTask?.record ?? record;
      if (currentTask?.running && currentTask.stopReason !== "none") {
        throw new Error(
          `ACP task "${taskId}" is currently stopping. Wait for it to finish stopping before sending a follow-up.`,
        );
      }

      if (currentTask?.running) {
        if (currentTask.pendingSteer !== null) {
          currentTask.pendingSteer.prompts.push(prompt);
          if (trimmedTitle !== undefined) currentTask.pendingSteer.title = trimmedTitle;
          if (trimmedModel !== undefined) currentTask.pendingSteer.model = trimmedModel;
          if (trimmedThinking !== undefined) currentTask.pendingSteer.thinkingLevel = trimmedThinking;
          currentTask.pendingSteer.agentConfig = agentConfig;
        } else {
          currentTask.pendingSteer = {
            prompts: [prompt],
            title: trimmedTitle,
            model: trimmedModel,
            thinkingLevel: trimmedThinking,
            agentConfig,
          };
        }

        const restartedAt = Date.now();
        currentTask.record = {
          ...currentTask.record,
          agentName: agentConfig.name,
          title: trimmedTitle || currentTask.record.title,
          model: trimmedModel || currentTask.record.model,
          thinkingLevel: trimmedThinking || currentTask.record.thinkingLevel,
          status: "running",
          error: null,
          startedAt: restartedAt,
          updatedAt: restartedAt,
        };
        currentTask.pendingPermissions = 0;
        // Cancel permissions before aborting so PermissionBridge records the steer reason instead of the default abort reason.
        this.deps.permissionBridge.cancelAllForTask(taskId, "ACP task redirected by follow-up");
        currentTask.abortController?.abort();

        await this.deps.store.put(currentTask.record);
        this.emitTaskUpdated(currentTask);
        this.markTaskContextDirty(toolCtx.sessionID);

        return {
          task: toTaskSummary(currentTask.record, 0),
          isFollowUp: true,
          steered: true,
          ...(warning !== undefined ? { warning } : {}),
        };
      }

      const nextRecord: StoredTaskRecord = {
        ...currentRecord,
        agentName: agentConfig.name,
        title: trimmedTitle || currentRecord.title,
        model: trimmedModel || currentRecord.model,
        thinkingLevel: trimmedThinking || currentRecord.thinkingLevel,
        status: "running",
        error: null,
        startedAt: now,
        updatedAt: now,
      };

      const task: RuntimeTask =
        currentTask ??
        ({
          record: nextRecord,
          epoch: randomUUID(),
          running: false,
          stopReason: "none",
          pendingPermissions: 0,
          sessionDeleted: false,
          pendingSteer: null,
          turnSeq: 0,
        } satisfies RuntimeTask);

      task.record = nextRecord;
      task.running = true;
      task.stopReason = "none";
      task.pendingPermissions = 0;
      task.sessionDeleted = false;
      task.pendingSteer = null;
      task.abortController = new AbortController();
      this.runtimeTasks.set(taskId, task);

      await this.deps.store.put(task.record);
      this.emitTaskUpdated(task);
      this.markTaskContextDirty(toolCtx.sessionID);

      void this.runTaskLoop(task, agentConfig, { ...input, prompt });

      return {
        task: toTaskSummary(task.record, 0),
        isFollowUp: true,
        steered: false,
        ...(warning !== undefined ? { warning } : {}),
      };
    }

    const agentId = input.agent?.trim();
    if (!agentId) {
      throw new Error(`\`agent\` is required when starting a new ACP task. ${await this.formatEnabledAgentsHint()}`);
    }

    const agentConfig = await this.deps.getAgent(agentId);
    if (agentConfig === undefined) {
      throw new Error(`Unknown ACP agent "${agentId}". ${await this.formatEnabledAgentsHint()}`);
    }
    if (!agentConfig.enabled) {
      throw new Error(`ACP agent "${agentId}" is disabled. Ask the user to enable it in ACP settings first.`);
    }

    const taskId = generateTaskId();
    const title = input.title?.trim() || deriveTaskTitle(prompt);
    let mailboxReservation: MailboxMcpReservation | undefined;
    let warning: string | undefined;
    const mailboxOption = parseMailboxOption(input.mailbox);
    if (mailboxOption.enabled) {
      try {
        mailboxReservation = await this.deps.ctx.rpc(MailboxRpc).reserveMcp({
          parentSessionID: toolCtx.sessionID,
          parentAgent: toolCtx.agent,
          alias: input.title?.trim() || agentConfig.id,
          title,
          ...(mailboxOption.group !== undefined ? { group: mailboxOption.group } : {}),
          externalRefs: [{ namespace: "acp.task", id: taskId }],
        });
      } catch (error) {
        if (!isRpcUnavailableError(error)) {
          throw new Error(`opencode-mailbox is unavailable: ${formatError(error)}`);
        }
        warning = "opencode-mailbox is not loaded; delegated without mailbox.";
        logWarn("acp", warning);
      }
    }

    const record: StoredTaskRecord = {
      id: taskId,
      opencodeSessionId: toolCtx.sessionID,
      location: this.deps.ctx.location.directory,
      agentId: agentConfig.id,
      agentName: agentConfig.name,
      acpSessionId: null,
      title,
      model: input.model?.trim() || null,
      thinkingLevel: input.thinking_level?.trim() || null,
      status: "running",
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };

    const task: RuntimeTask = {
      record,
      epoch: randomUUID(),
      abortController: new AbortController(),
      running: true,
      stopReason: "none",
      pendingPermissions: 0,
      sessionDeleted: false,
      pendingSteer: null,
      turnSeq: 0,
      ...(mailboxReservation !== undefined ? { mailboxReservation } : {}),
    };
    this.runtimeTasks.set(taskId, task);

    try {
      await this.deps.store.put(record);
    } catch (error) {
      await this.releasePendingMailbox(task);
      throw error;
    }
    this.emitTaskUpdated(task);
    this.markTaskContextDirty(toolCtx.sessionID);

    void this.runTaskLoop(task, agentConfig, { ...input, prompt });

    return {
      task: toTaskSummary(record, 0),
      isFollowUp: false,
      steered: false,
      ...(warning !== undefined ? { warning } : {}),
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
    task.pendingSteer = null;
    task.pendingPermissions = 0;
    task.abortController?.abort();
    this.deps.permissionBridge.cancelAllForTask(taskId);
    void this.releasePendingMailbox(task);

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
    this.markTaskContextDirty(opencodeSessionId);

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
        pendingSteer: null,
        turnSeq: 0,
      };
      this.runtimeTasks.set(taskId, task);
    }

    const activeSession = this.getUsableSession(task);
    if (activeSession !== undefined) {
      // Flush coalesced deltas before capturing the snapshot so revision boundaries stay exact.
      task.timelinePublisher?.flush();
      const snapshot = toTimelineSnapshot(
        record.id,
        task.epoch,
        activeSession.getTimeline(),
        false,
        task.timelineProjector,
      );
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
    this.cleanedLegacyInstructionSessions.delete(opencodeSessionId);
    this.taskContextStates.delete(opencodeSessionId);
    this.deps.permissionBridge.cancelAllForSession(opencodeSessionId);

    for (const [taskId, task] of [...this.runtimeTasks.entries()]) {
      if (task.record.opencodeSessionId !== opencodeSessionId) continue;
      task.sessionDeleted = true;
      task.stopReason = "session_deleted";
      task.pendingSteer = null;
      task.pendingPermissions = 0;
      task.abortController?.abort();
      void this.releasePendingMailbox(task);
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

  handleSessionMoved(opencodeSessionId: string): void {
    this.taskContextStates.delete(opencodeSessionId);

    // Stop local runtime handles on the old location without deleting the shared task index
    // and without emitting a misleading "stopped by user" synthetic result.
    this.deps.permissionBridge.cancelAllForSession(opencodeSessionId);
    for (const [taskId, task] of [...this.runtimeTasks.entries()]) {
      if (task.record.opencodeSessionId !== opencodeSessionId) continue;
      task.pendingSteer = null;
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
      task.pendingSteer = null;
      task.pendingPermissions = 0;
      task.abortController?.abort();
      void this.releasePendingMailbox(task);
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
    this.taskContextStates.clear();
    await Promise.allSettled(writes);
  }

  private async runTaskLoop(
    task: RuntimeTask,
    initialAgentConfig: AgentConfig,
    initialInput: DelegateInput,
  ): Promise<void> {
    let currentAgentConfig = initialAgentConfig;
    let currentInput: DelegateInput = initialInput;
    let outcomeStatus: "completed" | "failed" | "cancelled" = "completed";
    let outcomeError: string | null = null;
    let outputText = "";

    try {
      while (true) {
        task.turnSeq += 1;
        const turnAbort = task.abortController ?? new AbortController();
        task.abortController = turnAbort;
        let startTurnNumber = 1;
        let promptDispatched = false;
        outcomeStatus = "completed";
        outcomeError = null;
        outputText = "";

        try {
          if (this.shouldAbort(task, turnAbort.signal)) {
            outcomeStatus = "cancelled";
          } else {
            const session = await this.acquireOrRestoreSession(task, currentAgentConfig);
            if (this.shouldAbort(task, turnAbort.signal)) {
              outcomeStatus = "cancelled";
            } else {
              await this.applySessionOptions(task, session, currentAgentConfig, currentInput);
              if (this.shouldAbort(task, turnAbort.signal)) {
                outcomeStatus = "cancelled";
              } else {
                startTurnNumber = session.getTimeline().currentTurn + 1;
                promptDispatched = true;
                const promptText = this.promptWithMailbox(task, currentInput.prompt);
                const response = await session.prompt(promptText, { signal: turnAbort.signal });
                task.timelinePublisher?.flush();

                if (task.stopReason !== "none" || turnAbort.signal.aborted || response.stopReason === "cancelled") {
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
          if (task.stopReason !== "none" || turnAbort.signal.aborted || error instanceof AcpCancelledError) {
            outcomeStatus = "cancelled";
            outcomeError = null;
          } else {
            outcomeStatus = "failed";
            outcomeError = formatError(error);
            logWarn(`acp:${currentAgentConfig.id}`, `task "${task.record.id}" failed: ${outcomeError}`);
          }
          const session = this.getUsableSession(task);
          if (session !== undefined) {
            outputText = extractTurnAssistantText(session.getTimeline(), startTurnNumber);
          }
        }

        // Hard stops always win over pending steers.
        if (task.stopReason !== "none" || this.disposed || this.isSessionDeleted(task)) {
          task.pendingSteer = null;
          break;
        }

        const steer = task.pendingSteer;
        if (steer !== null) {
          task.pendingSteer = null;
          const steeredPrompt = steer.prompts.join("\n\n");
          // If steered during session startup before Turn 1 was sent, preserve the unsent initial prompt.
          const combinedPrompt = !promptDispatched ? `${currentInput.prompt}\n\n${steeredPrompt}` : steeredPrompt;
          const nextModel = steer.model ?? (!promptDispatched ? currentInput.model : undefined);
          const nextThinking = steer.thinkingLevel ?? (!promptDispatched ? currentInput.thinking_level : undefined);
          currentAgentConfig = steer.agentConfig;
          currentInput = {
            agent: task.record.agentId,
            task_id: task.record.id,
            prompt: combinedPrompt,
            ...(steer.title !== undefined ? { title: steer.title } : {}),
            ...(nextModel !== undefined ? { model: nextModel } : {}),
            ...(nextThinking !== undefined ? { thinking_level: nextThinking } : {}),
          };
          task.abortController = new AbortController();
          task.pendingPermissions = 0;
          continue;
        }

        break;
      }
    } finally {
      this.deps.permissionBridge.cancelAllForTask(task.record.id);
      task.timelinePublisher?.flush();

      const session = this.getUsableSession(task);
      if (session !== undefined) {
        task.timelineCache = toTimelineSnapshot(
          task.record.id,
          task.epoch,
          session.getTimeline(),
          false,
          task.timelineProjector,
        );
      }

      const stopReason = task.stopReason;
      task.running = false;
      task.stopReason = "none";
      task.pendingSteer = null;
      task.abortController = undefined;
      task.pendingPermissions = 0;
      void this.releasePendingMailbox(task);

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

        this.markTaskContextDirty(task.record.opencodeSessionId);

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
      const restorePromise: Promise<LoadTimelineResult> = (async () => {
        try {
          const client = await this.deps.pool.acquireClient(agentConfig);
          const liveOnClient = client.getSession(acpSessionId);
          if (liveOnClient !== undefined && liveOnClient.getSnapshot().lifecycle === "active") {
            restoredSession = liveOnClient;
            this.attachSession(task, liveOnClient, false, true, client, agentConfig);
            const snapshot = toTimelineSnapshot(
              task.record.id,
              task.epoch,
              liveOnClient.getTimeline(),
              false,
              task.timelineProjector,
            );
            task.timelineCache = snapshot;
            return { timeline: snapshot };
          }

          const restored = await this.restoreSession(task, client, agentConfig, acpSessionId);
          restoredSession = restored.session;
          this.attachSession(
            task,
            restored.session,
            restored.loadedHistory,
            true,
            client,
            agentConfig,
            restored.browserReservation,
          );
          const snapshot = toTimelineSnapshot(
            task.record.id,
            task.epoch,
            restored.session.getTimeline(),
            restored.loadedHistory,
            task.timelineProjector,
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
    if (
      task.mailboxReservation !== undefined &&
      task.mailboxActivatedSessionId === undefined &&
      client.agentCapabilities?.mcpCapabilities?.http !== true
    ) {
      await this.releasePendingMailbox(task);
      throw new Error(`ACP agent "${agentConfig.name}" does not support HTTP MCP servers required for mailbox.`);
    }
    this.releaseTaskBrowserReservation(task);
    const browserReservation = await this.reserveBrowserForSession(task, client, agentConfig);
    let session: AcpSession;
    try {
      const mcpServers = this.buildMcpServers(task, browserReservation);
      session = await client.newSession({
        cwd: this.deps.ctx.location.directory,
        ...(mcpServers !== undefined ? { mcpServers } : {}),
      });
      await this.activateMailboxForSession(task, session.sessionId, agentConfig);
    } catch (error) {
      this.releaseBrowserReservation(browserReservation);
      await this.releasePendingMailbox(task);
      throw error;
    }
    const attachedBrowserReservation = await this.finalizeBrowserReservation(
      task,
      browserReservation,
      session.sessionId,
      agentConfig,
    );
    task.record = {
      ...task.record,
      acpSessionId: session.sessionId,
      updatedAt: Date.now(),
    };
    this.attachSession(task, session, false, false, client, agentConfig, attachedBrowserReservation);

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

  private mailboxMcpServers(task: RuntimeTask): McpServer[] | undefined {
    const mcp = task.mailboxReservation?.mcp;
    if (mcp === undefined) return undefined;
    return [
      {
        type: mcp.type,
        name: mcp.name,
        url: mcp.url,
        headers: mcp.headers.map((header) => ({ name: header.name, value: header.value })),
      } as McpServer,
    ];
  }

  private async activateMailboxForSession(
    task: RuntimeTask,
    acpSessionId: string,
    agentConfig: AgentConfig,
  ): Promise<void> {
    const reservation = task.mailboxReservation;
    if (reservation === undefined) return;
    await this.deps.ctx.rpc(MailboxRpc).activateMcp({
      mailboxId: reservation.mailboxId,
      agent: agentConfig.id,
      title: task.record.title,
      externalRefs: [
        { namespace: "acp.task", id: task.record.id },
        { namespace: "acp.session", id: acpSessionId },
      ],
    });
    task.mailboxActivatedSessionId = acpSessionId;
  }

  private async releasePendingMailbox(task: RuntimeTask): Promise<void> {
    const reservation = task.mailboxReservation;
    if (reservation === undefined || task.mailboxActivatedSessionId !== undefined) {
      return;
    }
    task.mailboxReservation = undefined;
    await this.deps.ctx
      .rpc(MailboxRpc)
      .releaseMailbox({ mailboxId: reservation.mailboxId })
      .catch((error: unknown) => {
        if (isRpcUnavailableError(error)) {
          return;
        }
        logDebug("acp", `could not release mailbox "${reservation.mailboxId}": ${formatError(error)}`);
      });
  }

  private promptWithMailbox(task: RuntimeTask, prompt: string): string {
    const reservation = task.mailboxReservation;
    if (reservation === undefined || task.mailboxPromptInjected === true) return prompt;
    task.mailboxPromptInjected = true;
    return `${reservation.constantBlock}\n\n${prompt}`;
  }

  private buildMcpServers(
    task: RuntimeTask,
    browserReservation: BrowserDelegationReservation | undefined,
  ): McpServer[] | undefined {
    const servers: McpServer[] = [];
    const mailboxServers = this.mailboxMcpServers(task);
    if (mailboxServers !== undefined) {
      servers.push(...mailboxServers);
    }
    if (browserReservation !== undefined) {
      servers.push({
        type: browserReservation.mcp.type,
        name: browserReservation.mcp.name,
        url: browserReservation.mcp.url,
        headers: browserReservation.mcp.headers.map((header) => ({ name: header.name, value: header.value })),
      } as McpServer);
    }
    return servers.length > 0 ? servers : undefined;
  }

  private async reserveBrowserForSession(
    task: RuntimeTask,
    client: AcpClient,
    agentConfig: AgentConfig,
  ): Promise<BrowserDelegationReservation | undefined> {
    if (client.agentCapabilities?.mcpCapabilities?.http !== true) {
      return undefined;
    }

    try {
      const result = await this.deps.ctx.rpc(BrowserRpc).reserveDelegation({
        parentSessionID: task.record.opencodeSessionId,
        taskId: task.record.id,
        agent: agentConfig.id,
        title: task.record.title,
      });
      if (!result.available) {
        return undefined;
      }
      const reservation: BrowserDelegationReservation = {
        reservationId: result.reservationId,
        mcp: result.mcp,
      };
      if (this.isTaskDetached(task)) {
        this.releaseBrowserReservation(reservation);
        return undefined;
      }
      return reservation;
    } catch (error) {
      if (isRpcUnavailableError(error)) {
        return undefined;
      }
      logWarn(
        `acp:${agentConfig.id}`,
        `could not reserve browser MCP for task "${task.record.id}": ${formatError(error)}`,
      );
      return undefined;
    }
  }

  private async finalizeBrowserReservation(
    task: RuntimeTask,
    reservation: BrowserDelegationReservation | undefined,
    acpSessionId: string,
    agentConfig: AgentConfig,
  ): Promise<BrowserDelegationReservation | undefined> {
    if (reservation === undefined) {
      return undefined;
    }
    if (this.isTaskDetached(task)) {
      this.releaseBrowserReservation(reservation);
      return undefined;
    }
    await this.activateBrowserForSession(task, reservation, acpSessionId, agentConfig);
    if (this.isTaskDetached(task)) {
      this.releaseBrowserReservation(reservation);
      return undefined;
    }
    return reservation;
  }

  private async activateBrowserForSession(
    task: RuntimeTask,
    reservation: BrowserDelegationReservation,
    acpSessionId: string,
    agentConfig: AgentConfig,
  ): Promise<void> {
    if (reservation.activatedSessionId === acpSessionId) {
      return;
    }
    try {
      await this.deps.ctx.rpc(BrowserRpc).activateDelegation({
        reservationId: reservation.reservationId,
        acpSessionID: acpSessionId,
        agent: agentConfig.id,
        title: task.record.title,
      });
      reservation.activatedSessionId = acpSessionId;
    } catch (error) {
      logWarn(
        `acp:${agentConfig.id}`,
        `could not activate browser MCP for task "${task.record.id}": ${formatError(error)}`,
      );
    }
  }

  private releaseBrowserReservation(reservation: BrowserDelegationReservation | undefined): void {
    if (reservation === undefined) {
      return;
    }
    void this.deps.ctx
      .rpc(BrowserRpc)
      .releaseDelegation({ reservationId: reservation.reservationId })
      .catch((error: unknown) => {
        if (isRpcUnavailableError(error)) {
          return;
        }
        logDebug("acp", `could not release browser reservation "${reservation.reservationId}": ${formatError(error)}`);
      });
  }

  private releaseTaskBrowserReservation(task: RuntimeTask): void {
    const reservation = task.browserReservation;
    if (reservation === undefined) {
      return;
    }
    task.browserReservation = undefined;
    this.releaseBrowserReservation(reservation);
  }

  private async restoreSession(
    task: RuntimeTask,
    client: AcpClient,
    agentConfig: AgentConfig,
    acpSessionId: string,
  ): Promise<{
    readonly session: AcpSession;
    readonly loadedHistory: boolean;
    readonly browserReservation?: BrowserDelegationReservation;
  }> {
    const cwd = this.deps.ctx.location.directory;
    const canLoad = Boolean(client.agentCapabilities?.loadSession);
    const canResume = Boolean(client.agentCapabilities?.sessionCapabilities?.resume);

    if (!canLoad && !canResume) {
      throw new Error(
        `ACP agent "${agentConfig.name}" does not support loading or resuming session "${acpSessionId}".`,
      );
    }

    this.releaseTaskBrowserReservation(task);
    const browserReservation = await this.reserveBrowserForSession(task, client, agentConfig);
    const mcpServers = this.buildMcpServers(task, browserReservation);

    try {
      // Prefer loadSession so full history is hydrated in memory before prompting; fall back to resumeSession.
      if (canLoad) {
        try {
          const session = await client.loadSession({
            sessionId: acpSessionId,
            cwd,
            ...(mcpServers !== undefined ? { mcpServers } : {}),
          });
          await this.activateMailboxForSession(task, session.sessionId, agentConfig);
          const attachedBrowserReservation = await this.finalizeBrowserReservation(
            task,
            browserReservation,
            session.sessionId,
            agentConfig,
          );
          return { session, loadedHistory: true, browserReservation: attachedBrowserReservation };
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
        const session = await client.resumeSession({
          sessionId: acpSessionId,
          cwd,
          ...(mcpServers !== undefined ? { mcpServers } : {}),
        });
        await this.activateMailboxForSession(task, session.sessionId, agentConfig);
        const attachedBrowserReservation = await this.finalizeBrowserReservation(
          task,
          browserReservation,
          session.sessionId,
          agentConfig,
        );
        return { session, loadedHistory: false, browserReservation: attachedBrowserReservation };
      }

      throw new Error(
        `ACP agent "${agentConfig.name}" does not support loading or resuming session "${acpSessionId}".`,
      );
    } catch (error) {
      this.releaseBrowserReservation(browserReservation);
      throw error;
    }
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

  private async loadTimelineFromAgent(task: RuntimeTask): Promise<LoadTimelineResult> {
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
        this.attachSession(task, live, false, true, client, agentConfig);
        const snapshot = toTimelineSnapshot(
          task.record.id,
          task.epoch,
          live.getTimeline(),
          false,
          task.timelineProjector,
        );
        task.timelineCache = snapshot;
        return { timeline: snapshot };
      }

      if (!client.agentCapabilities?.loadSession) {
        return {
          timeline: null,
          error: `Agent "${agentConfig.name}" does not support loading session history (session/load).`,
        };
      }

      this.releaseTaskBrowserReservation(task);
      const browserReservation = await this.reserveBrowserForSession(task, client, agentConfig);
      let session: AcpSession;
      try {
        const mcpServers = this.buildMcpServers(task, browserReservation);
        session = await client.loadSession({
          sessionId: acpSessionId,
          cwd: this.deps.ctx.location.directory,
          ...(mcpServers !== undefined ? { mcpServers } : {}),
        });
        await this.activateMailboxForSession(task, session.sessionId, agentConfig);
      } catch (error) {
        this.releaseBrowserReservation(browserReservation);
        throw error;
      }
      const attachedBrowserReservation = await this.finalizeBrowserReservation(
        task,
        browserReservation,
        session.sessionId,
        agentConfig,
      );
      this.attachSession(task, session, true, true, client, agentConfig, attachedBrowserReservation);
      const snapshot = toTimelineSnapshot(
        task.record.id,
        task.epoch,
        session.getTimeline(),
        true,
        task.timelineProjector,
      );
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
    client: AcpClient,
    agentConfig: AgentConfig,
    browserReservation?: BrowserDelegationReservation,
  ): void {
    if (task.activeSession === session) {
      if (browserReservation !== undefined && browserReservation !== task.browserReservation) {
        this.releaseBrowserReservation(browserReservation);
      }
      return;
    }

    const shouldRotateEpoch =
      forceRotateEpoch || loadedFromAgent || task.activeSession !== undefined || task.timelineCache !== undefined;
    this.detachSession(task, { closeRemote: false });
    task.timelineProjector = this.adapters.createSessionProjector({
      taskId: task.record.id,
      cwd: this.deps.ctx.location.directory,
      agentId: task.record.agentId,
      agentConfig,
      agentInfo: client.agentInfo ?? null,
      agentCapabilities: client.agentCapabilities ?? null,
    });

    // Reuse the initial epoch on first newSession attachment so any empty snapshot
    // served while newSession was in flight merges cleanly with live patches.
    const epoch = shouldRotateEpoch ? randomUUID() : task.epoch;
    task.epoch = epoch;
    task.activeSession = session;
    if (this.isTaskDetached(task)) {
      this.releaseBrowserReservation(browserReservation);
    } else {
      task.browserReservation = browserReservation;
    }

    task.unregisterPermission = this.deps.pool.registerPermissionHandler(session.sessionId, (request, hostCtx) => {
      const callTurnSeq = task.turnSeq;
      return this.deps.permissionBridge.requestPermission(
        {
          taskId: task.record.id,
          opencodeSessionId: task.record.opencodeSessionId,
          agentId: task.record.agentId,
          agentName: task.record.agentName,
          abortSignal: task.abortController?.signal ?? new AbortController().signal,
          onPendingChange: (delta) => this.handlePendingPermissionDelta(task, delta, callTurnSeq),
        },
        request,
        hostCtx,
      );
    });

    const projector = task.timelineProjector;
    task.timelinePublisher = new TimelinePublisher({
      opencodeSessionId: task.record.opencodeSessionId,
      taskId: task.record.id,
      epoch,
      session,
      ...(projector !== undefined && !projector.isNoop
        ? { projectItem: (item: TimelineItem) => projector.projectItem(item) }
        : {}),
      emit: async (patch) => {
        if (this.disposed || this.isSessionDeleted(task) || this.events === undefined) {
          return;
        }
        await this.events.emit("timelinePatch", patch);
      },
    });

    task.timelineCache = toTimelineSnapshot(
      task.record.id,
      epoch,
      session.getTimeline(),
      loadedFromAgent,
      task.timelineProjector,
    );

    // ACP reports session-level usage through `usage_update`; mirror it into the task record so
    // `listTasks` and `taskUpdated` carry the latest context usage.
    // A null snapshot means the agent has not reported usage for this session object yet, so keep
    // the last known value instead of clearing it (e.g. after `session/load` without a replay).
    const syncUsage = (): void => {
      const usage = toUsageSummary(session.getSnapshot().usage);
      if (usage === null || usageEquals(task.record.usage, usage)) {
        return;
      }
      task.record = { ...task.record, usage };
      this.emitTaskUpdated(task);
    };
    syncUsage();
    task.unregisterUsage = session.subscribe((event) => {
      if (event.type === "snapshot") {
        syncUsage();
      }
    });

    void session.closed.then(() => {
      if (task.activeSession !== session) return;
      task.timelinePublisher?.flush();
      task.timelineCache = toTimelineSnapshot(
        task.record.id,
        task.epoch,
        session.getTimeline(),
        task.timelineCache?.loadedFromAgent ?? false,
        task.timelineProjector,
      );
      this.detachSession(task, { closeRemote: false });
    });
  }

  private detachSession(task: RuntimeTask, options: { readonly closeRemote: boolean }): void {
    const session = task.activeSession;
    task.activeSession = undefined;
    this.releaseTaskBrowserReservation(task);
    task.unregisterUsage?.();
    task.unregisterUsage = undefined;
    task.timelinePublisher?.dispose();
    task.timelinePublisher = undefined;
    task.timelineProjector?.dispose();
    task.timelineProjector = undefined;
    task.unregisterPermission?.();
    task.unregisterPermission = undefined;

    if (options.closeRemote && session !== undefined && session.getSnapshot().canClose) {
      void session.close().catch((error: unknown) => {
        logDebug("acp", `could not close ACP session "${session.sessionId}": ${error}`);
      });
    }
  }

  private handlePendingPermissionDelta(task: RuntimeTask, delta: 1 | -1, callTurnSeq: number): void {
    // Ignore stale Turn N cleanup deltas after a steer has advanced to Turn N+1.
    if (callTurnSeq !== task.turnSeq) {
      return;
    }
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
    this.markTaskContextDirty(task.record.opencodeSessionId);
  }

  private async formatEnabledAgentsHint(): Promise<string> {
    const agents = await this.deps.getAgents();
    const enabledIds = agents
      .filter((agent) => agent.enabled)
      .map((agent) => agent.id)
      .sort((a, b) => a.localeCompare(b));
    return enabledIds.length > 0
      ? `Enabled agents: ${enabledIds.join(", ")}.`
      : "No ACP agents are currently enabled. Ask the user to configure or enable an ACP agent in ACP settings first.";
  }

  private async injectBackgroundResult(
    task: RuntimeTask,
    status: "completed" | "failed" | "cancelled",
    outputText: string,
    errorText: string | null,
    isManualStop: boolean,
  ): Promise<void> {
    if (this.isSessionDeleted(task) || (await this.deps.getSessionKind(task.record.opencodeSessionId)) !== "primary") {
      return;
    }

    const message = buildBackgroundResultMessage(
      task.record,
      status,
      status === "cancelled" ? "" : await formatResultBody(task.record.id, outputText),
      errorText,
      isManualStop,
    );

    try {
      await this.deps.ctx.session.synthetic({
        id: `msg_acp_result_${task.record.id}_${task.record.updatedAt}_${status}`,
        sessionID: task.record.opencodeSessionId,
        text: message.text,
        description: message.description,
        delivery: "steer",
        resume: !isManualStop,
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
      logWarn("acp", `could not deliver synthetic result for task "${task.record.id}": ${formatError(error)}`);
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

  private isTaskDetached(task: RuntimeTask): boolean {
    return this.disposed || this.isSessionDeleted(task) || this.runtimeTasks.get(task.record.id) !== task;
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
