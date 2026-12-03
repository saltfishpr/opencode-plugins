import type {
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionOutcome,
  RequestPermissionRequest,
  SessionUpdate,
  ToolCallContent,
} from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import { AcpCancelledError, type AcpClient, type AcpSession, type ConfigOption } from "./acp/index.js";
import { applySessionMode, selectConfigOption, type AgentManager } from "./agents.js";
import type { Config } from "./config.js";
import type { TurnContext } from "./interaction/permission.js";
import { logInfo, logWarn } from "./log.js";
import { explainAcpError, planMarkdown, planSnapshot } from "./projector/model.js";
import type { TaskDetailView, TaskEntryView, TaskStatus, TaskSummaryView, TaskUpdatedEvent } from "./rpc.js";

/** Maximum number of tasks kept in memory across all sessions. */
const MAX_TOTAL_TASKS = 200;
/** Maximum number of tasks kept per parent session. */
const MAX_SESSION_TASKS = 50;
/** How long to wait for a steered round's cancel to settle before starting the next round. */
const STEER_CANCEL_TIMEOUT_MS = 5_000;
/** Throttle interval for streaming update notifications to GUI clients. */
const STREAM_EMIT_INTERVAL_MS = 150;
/** Maximum text length per tool output stored in task detail entries. */
const MAX_TOOL_OUTPUT_CHARS = 16_000;
/** Maximum final text length reported back to the parent session. */
const MAX_REPORT_CHARS = 32_000;

export interface TaskInteractions {
  readonly requestPermission: (
    params: RequestPermissionRequest,
    turn: TurnContext,
  ) => Promise<RequestPermissionOutcome>;
  readonly requestElicitation: (
    params: CreateElicitationRequest,
    turn: TurnContext,
  ) => Promise<CreateElicitationResponse>;
}

export interface StartTaskInput {
  readonly parentSessionID: string;
  readonly cwd: string;
  readonly agentID?: string;
  readonly description?: string;
  readonly prompt: string;
  readonly taskID?: string;
  readonly model?: string;
  readonly thought?: string;
  readonly mode?: string;
}

export interface StartTaskResult {
  readonly task: TaskSummaryView;
  readonly continued: boolean;
  readonly steered: boolean;
}

interface MutableTaskEntry {
  id: string;
  kind: TaskEntryView["kind"];
  text: string;
  createdAt: number;
  toolCallId?: string;
  toolName?: string;
  toolTitle?: string;
  toolStatus?: "running" | "completed" | "error";
  toolOutput?: string;
}

interface InternalTask {
  readonly id: string;
  readonly parentSessionID: string;
  readonly cwd: string;
  readonly agentID: string;
  readonly agentName: string;
  description: string;
  acpSessionID?: string;
  model?: string;
  thought?: string;
  mode?: string;
  status: TaskStatus;
  round: number;
  readonly startedAt: number;
  updatedAt: number;
  completedAt?: number;
  error?: string;
  pendingInteractions: number;
  readonly entries: MutableTaskEntry[];
  readonly toolIndex: Map<string, number>;
  controller?: AbortController;
  runningPromise?: Promise<void>;
  /** Round number currently being superseded by a follow-up steer. */
  steeredRound?: number;
  /** True when the parent session was deleted so no synthetic report should be delivered. */
  parentDeleted: boolean;
}

export type TaskUpdateListener = (event: TaskUpdatedEvent) => void;

/**
 * Owns background ACP Tasks delegated from native OpenCode sessions via `acp_delegate`.
 *
 * Each task runs in its own ACP root session, completely decoupled from OpenCode's
 * `metadata.acp` whole-session binding and `parentID` subagent tree. Completion
 * reports are delivered back to the parent session via `ctx.session.synthetic`
 * with `delivery: "queue"` so they never interrupt an in-flight parent turn.
 */
export class AcpTaskManager {
  private readonly tasks = new Map<string, InternalTask>();
  private readonly listeners = new Set<TaskUpdateListener>();
  private readonly emitTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly agents: AgentManager) {}

  subscribe(listener: TaskUpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(parentSessionID: string): TaskSummaryView[] {
    const result: TaskSummaryView[] = [];
    for (const task of this.tasks.values()) {
      if (task.parentSessionID === parentSessionID) result.push(toSummary(task));
    }
    return result.sort((a, b) => b.startedAt - a.startedAt);
  }

  get(parentSessionID: string, taskID: string): TaskDetailView | undefined {
    const task = this.tasks.get(taskID);
    if (task === undefined || task.parentSessionID !== parentSessionID) return undefined;
    return toDetail(task);
  }

  async startOrContinue(
    ctx: Plugin.Context,
    config: Config,
    interactions: TaskInteractions,
    input: StartTaskInput,
  ): Promise<StartTaskResult> {
    const prompt = input.prompt.trim();
    if (prompt.length === 0) throw new Error("`prompt` must not be empty.");

    if (input.taskID !== undefined) {
      const existing = this.tasks.get(input.taskID);
      if (existing === undefined) throw new Error(`ACP task not found: ${input.taskID}`);
      if (existing.parentSessionID !== input.parentSessionID) {
        throw new Error(`ACP task ${input.taskID} does not belong to the current session.`);
      }
      if (input.agentID !== undefined && input.agentID !== existing.agentID) {
        throw new Error(
          `ACP task ${input.taskID} belongs to agent "${existing.agentID}", not "${input.agentID}". Omit taskID to start a new task on "${input.agentID}".`,
        );
      }

      const wasRunning = existing.status === "running" || existing.status === "requires_action";
      if (wasRunning && existing.controller !== undefined) {
        // Steer: cancel the in-flight round silently and start a fresh round with the new instructions.
        existing.steeredRound = existing.round;
        existing.controller.abort();
        if (existing.runningPromise !== undefined) {
          await waitWithTimeout(existing.runningPromise, STEER_CANCEL_TIMEOUT_MS);
        }
      }

      if (input.description !== undefined && input.description.trim().length > 0) {
        existing.description = input.description.trim();
      }
      if (input.model !== undefined) existing.model = input.model;
      if (input.thought !== undefined) existing.thought = input.thought;
      if (input.mode !== undefined) existing.mode = input.mode;

      this.launchRound(ctx, interactions, existing, prompt);
      return { task: toSummary(existing), continued: true, steered: wasRunning };
    }

    const agentID = input.agentID?.trim();
    if (agentID === undefined || agentID.length === 0) {
      throw new Error("`agent` is required when starting a new ACP task. Call `acp_agents` to see available agents.");
    }

    const agent = config.agents.find((item) => item.id === agentID);
    if (agent === undefined) {
      throw new Error(`Unknown ACP agent "${agentID}". Call \`acp_agents\` to see available agents.`);
    }
    const availability = this.agents.availability(agent);
    if (availability.phase === "disabled") {
      throw new Error(`ACP agent "${agentID}" is disabled.`);
    }
    if (availability.phase === "missing") {
      throw new Error(`ACP agent "${agentID}" executable was not found on this server.`);
    }
    if (availability.phase === "failed") {
      throw new Error(`ACP agent "${agentID}" failed to start (${availability.reason}).`);
    }

    const description = input.description?.trim() || prompt.slice(0, 60);
    const now = Date.now();
    const id = `acptask_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const task: InternalTask = {
      id,
      parentSessionID: input.parentSessionID,
      cwd: input.cwd,
      agentID: agent.id,
      agentName: agent.name,
      description,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.thought === undefined ? {} : { thought: input.thought }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      status: "running",
      round: 0,
      startedAt: now,
      updatedAt: now,
      pendingInteractions: 0,
      entries: [],
      toolIndex: new Map(),
      parentDeleted: false,
    };

    this.tasks.set(id, task);
    this.prune(input.parentSessionID);
    this.launchRound(ctx, interactions, task, prompt);
    return { task: toSummary(task), continued: false, steered: false };
  }

  cancel(parentSessionID: string, taskID: string): boolean {
    const task = this.tasks.get(taskID);
    if (task === undefined || task.parentSessionID !== parentSessionID) return false;
    if (task.status !== "running" && task.status !== "requires_action") return false;

    task.controller?.abort();
    return true;
  }

  cancelSession(parentSessionID: string): void {
    for (const [id, task] of [...this.tasks]) {
      if (task.parentSessionID !== parentSessionID) continue;
      task.parentDeleted = true;
      task.controller?.abort();
      if (task.acpSessionID !== undefined) {
        const client = this.agents.get(task.agentID)?.client;
        if (client?.agentCapabilities?.sessionCapabilities?.close != null) {
          void client.closeSession(task.acpSessionID).catch(() => {});
        }
      }
      this.clearEmitTimer(id);
      this.tasks.delete(id);
    }
  }

  close(): void {
    for (const [id, task] of this.tasks) {
      task.parentDeleted = true;
      task.controller?.abort();
      this.clearEmitTimer(id);
    }
    this.tasks.clear();
  }

  private launchRound(ctx: Plugin.Context, interactions: TaskInteractions, task: InternalTask, prompt: string): void {
    const round = task.round + 1;
    task.round = round;
    task.status = "running";
    task.completedAt = undefined;
    task.error = undefined;
    task.updatedAt = Date.now();
    task.entries.push({
      id: entryID(),
      kind: "prompt",
      text: prompt,
      createdAt: task.updatedAt,
    });

    const controller = new AbortController();
    task.controller = controller;
    this.emitNow(task);

    const run = this.executeRound(ctx, interactions, task, round, prompt, controller).finally(() => {
      if (task.controller === controller) task.controller = undefined;
      if (task.runningPromise === run) task.runningPromise = undefined;
    });
    task.runningPromise = run;
  }

  private async executeRound(
    ctx: Plugin.Context,
    interactions: TaskInteractions,
    task: InternalTask,
    round: number,
    prompt: string,
    controller: AbortController,
  ): Promise<void> {
    const entry = this.agents.get(task.agentID);
    if (entry === undefined) {
      await this.finishRound(ctx, task, round, "failed", `ACP agent "${task.agentID}" is not running.`);
      return;
    }

    let client: AcpClient;
    let session: AcpSession;
    try {
      client = await this.agents.ensureClient(task.agentID);
      session = await this.resolveTaskSession(client, task, entry.agent.defaultMode);
      await this.applyTaskSelection(session, task);
    } catch (error) {
      if (controller.signal.aborted) {
        await this.finishRound(ctx, task, round, "cancelled", "ACP task cancelled.");
        return;
      }
      const detail = explainAcpError(error, entry.client?.stderr);
      await this.finishRound(ctx, task, round, "failed", detail);
      return;
    }

    if (controller.signal.aborted) {
      await this.finishRound(ctx, task, round, "cancelled", "ACP task cancelled.");
      return;
    }

    const lock = this.agents.lock(task.agentID, session.sessionId);
    if (lock === undefined) {
      await this.finishRound(ctx, task, round, "failed", "ACP agent configuration is updating or disabled.");
      return;
    }
    const release = await lock;

    let roundText = "";
    const plans = new Map<string, string>();
    const unregisterTurn = this.agents.registerTurn(task.agentID, session.sessionId, {
      turn: {
        sessionID: task.parentSessionID,
        agentName: task.agentName,
        cwd: task.cwd,
        signal: controller.signal,
        taskLabel: task.description,
        onInteractionChange: (delta) => {
          task.pendingInteractions = Math.max(0, task.pendingInteractions + delta);
          if (task.status === "running" || task.status === "requires_action") {
            task.status = task.pendingInteractions > 0 ? "requires_action" : "running";
            task.updatedAt = Date.now();
            this.emitNow(task);
          }
        },
      },
      requestPermission: interactions.requestPermission,
      requestElicitation: interactions.requestElicitation,
    });

    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "update") return;
      roundText = this.applyUpdate(task, event.update, roundText, plans);
      this.scheduleEmit(task);
    });

    try {
      const response = await session.prompt(prompt, { signal: controller.signal });
      if (plans.size > 0) {
        for (const markdown of plans.values()) {
          task.entries.push({ id: entryID(), kind: "plan", text: markdown, createdAt: Date.now() });
        }
        plans.clear();
      }
      if (controller.signal.aborted || response.stopReason === "cancelled") {
        await this.finishRound(ctx, task, round, "cancelled", roundText || "ACP task cancelled.");
      } else {
        await this.finishRound(ctx, task, round, "completed", roundText);
      }
    } catch (error) {
      if (controller.signal.aborted || error instanceof AcpCancelledError) {
        await this.finishRound(ctx, task, round, "cancelled", roundText || "ACP task cancelled.");
      } else {
        const detail = explainAcpError(error, entry.client?.stderr);
        await this.finishRound(ctx, task, round, "failed", detail);
      }
    } finally {
      controller.abort();
      unsubscribe();
      unregisterTurn();
      release();
    }
  }

  private async resolveTaskSession(client: AcpClient, task: InternalTask, defaultMode: string): Promise<AcpSession> {
    if (task.acpSessionID !== undefined) {
      const existing = client.getSession(task.acpSessionID);
      if (existing?.getSnapshot().lifecycle === "active") return existing;

      const capabilities = client.agentCapabilities;
      if (capabilities?.sessionCapabilities?.resume != null) {
        try {
          return await client.resumeSession({ sessionId: task.acpSessionID, cwd: task.cwd });
        } catch (error) {
          logWarn("acp", `could not resume task session ${task.acpSessionID}: ${messageOf(error)}`);
        }
      }
      if (capabilities?.loadSession === true) {
        try {
          return await client.loadSession({ sessionId: task.acpSessionID, cwd: task.cwd });
        } catch (error) {
          logWarn("acp", `could not load task session ${task.acpSessionID}: ${messageOf(error)}`);
        }
      }

      task.entries.push({
        id: entryID(),
        kind: "notice",
        text: "Previous ACP session expired; started a fresh ACP session for this follow-up.",
        createdAt: Date.now(),
      });
    }

    const session = await client.newSession({ cwd: task.cwd });
    task.acpSessionID = session.sessionId;

    const initialMode = task.mode || defaultMode;
    if (initialMode.length > 0) {
      try {
        await applySessionMode(session, initialMode);
      } catch (error) {
        logWarn("acp", `could not set mode ${initialMode} on task ${task.id}: ${messageOf(error)}`);
      }
    }
    return session;
  }

  private async applyTaskSelection(session: AcpSession, task: InternalTask): Promise<void> {
    const snapshot = session.getSnapshot();
    if (task.mode !== undefined && task.mode.length > 0 && snapshot.mode !== task.mode) {
      await applySessionMode(session, task.mode);
    }

    if (task.model !== undefined && task.model.length > 0) {
      const modelOpt = selectConfigOption(session.getSnapshot().configOptions, "model");
      if (modelOpt !== undefined && modelOpt.currentValue !== task.model) {
        if (!modelOpt.options.some((opt) => opt.value === task.model)) {
          throw new Error(`Model "${task.model}" is not offered by agent "${task.agentID}".`);
        }
        await session.setConfigOption(modelOpt.id, task.model);
      }
    }

    if (task.thought !== undefined && task.thought.length > 0) {
      const thoughtOpt = selectConfigOption(session.getSnapshot().configOptions, "thought_level");
      if (thoughtOpt !== undefined && thoughtOpt.currentValue !== task.thought) {
        if (thoughtOpt.options.some((opt) => opt.value === task.thought)) {
          await session.setConfigOption(thoughtOpt.id, task.thought);
        }
      }
    }

    const finalSnap = session.getSnapshot();
    const currentModel = selectConfigOption(finalSnap.configOptions, "model")?.currentValue;
    if (currentModel !== undefined) task.model = currentModel;
    if (finalSnap.mode !== null) task.mode = finalSnap.mode;
  }

  private applyUpdate(
    task: InternalTask,
    update: SessionUpdate,
    roundText: string,
    plans: Map<string, string>,
  ): string {
    const now = Date.now();
    task.updatedAt = now;

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const chunk = blockText(update.content);
        if (chunk.length === 0) return roundText;
        const last = task.entries.at(-1);
        if (last?.kind === "text") last.text += chunk;
        else task.entries.push({ id: entryID(), kind: "text", text: chunk, createdAt: now });
        return roundText + chunk;
      }

      case "agent_thought_chunk": {
        if (update.content.type !== "text" || update.content.text.length === 0) return roundText;
        const last = task.entries.at(-1);
        if (last?.kind === "reasoning") last.text += update.content.text;
        else task.entries.push({ id: entryID(), kind: "reasoning", text: update.content.text, createdAt: now });
        return roundText;
      }

      case "tool_call":
      case "tool_call_update": {
        const id = update.toolCallId;
        const status = mapToolStatus(update.status);
        const title = update.title ?? update.name ?? update.kind ?? id;
        const output = formatToolContent(update.content);
        const existingIndex = task.toolIndex.get(id);
        if (existingIndex === undefined) {
          task.toolIndex.set(id, task.entries.length);
          task.entries.push({
            id: entryID(),
            kind: "tool",
            text: title,
            toolCallId: id,
            toolName: update.name ?? update.kind ?? "tool",
            toolTitle: title,
            toolStatus: status,
            ...(output.length > 0 ? { toolOutput: truncate(output, MAX_TOOL_OUTPUT_CHARS) } : {}),
            createdAt: now,
          });
        } else {
          const item = task.entries[existingIndex];
          if (item !== undefined) {
            if (update.title) {
              item.toolTitle = update.title;
              item.text = update.title;
            }
            if (update.status != null) {
              item.toolStatus = status;
            }
            if (output.length > 0) {
              item.toolOutput = truncate(output, MAX_TOOL_OUTPUT_CHARS);
            }
          }
        }
        return roundText;
      }

      case "plan":
      case "plan_update":
      case "plan_removed": {
        const snap = planSnapshot(update);
        if (snap?.type === "removed") plans.delete(snap.planId);
        else if (snap !== undefined) plans.set(snap.planId, planMarkdown(snap));
        return roundText;
      }

      case "notice": {
        const text = [update.title, update.description]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .join("\n");
        if (text.length > 0) {
          task.entries.push({ id: entryID(), kind: "notice", text, createdAt: now });
        }
        return roundText;
      }

      default:
        return roundText;
    }
  }

  private async finishRound(
    ctx: Plugin.Context,
    task: InternalTask,
    round: number,
    outcome: "completed" | "failed" | "cancelled",
    body: string,
  ): Promise<void> {
    // A steered round is immediately replaced by the follow-up round; skip terminal state and synthetic report.
    if (task.steeredRound === round) {
      task.steeredRound = undefined;
      return;
    }

    const now = Date.now();
    task.status = outcome;
    task.pendingInteractions = 0;
    task.updatedAt = now;
    task.completedAt = now;

    if (outcome === "failed") {
      task.error = body;
      task.entries.push({ id: entryID(), kind: "error", text: body, createdAt: now });
    } else if (outcome === "cancelled") {
      task.entries.push({ id: entryID(), kind: "notice", text: "Task cancelled.", createdAt: now });
    }

    this.emitNow(task);

    if (task.parentDeleted) return;

    const reportBody = truncate(
      body.trim() ||
        (outcome === "completed"
          ? "ACP task completed without a text response."
          : outcome === "failed"
            ? "ACP task failed."
            : "ACP task was cancelled."),
      MAX_REPORT_CHARS,
    );

    const safeDesc = escapeAttr(task.description);
    const text = [
      `<background-result kind="acp_task" taskID="${task.id}" agent="${task.agentID}" state="${outcome}" description="${safeDesc}">`,
      reportBody,
      "</background-result>",
    ].join("\n");

    try {
      await ctx.session.synthetic({
        sessionID: task.parentSessionID,
        description: `${task.agentName}: ${task.description}`,
        delivery: "queue",
        resume: true,
        text,
        metadata: {
          source: "acp_task",
          taskID: task.id,
          agent: task.agentID,
          state: outcome,
        },
      });
      logInfo("acp", `delivered ${outcome} report for ACP task ${task.id} to ${task.parentSessionID}`);
    } catch (error) {
      logWarn("acp", `could not deliver ACP task ${task.id} report to ${task.parentSessionID}: ${messageOf(error)}`);
    }
  }

  private scheduleEmit(task: InternalTask): void {
    if (this.emitTimers.has(task.id)) return;
    const timer = setTimeout(() => {
      this.emitTimers.delete(task.id);
      this.emitNow(task);
    }, STREAM_EMIT_INTERVAL_MS);
    timer.unref();
    this.emitTimers.set(task.id, timer);
  }

  private emitNow(task: InternalTask): void {
    this.clearEmitTimer(task.id);
    const event: TaskUpdatedEvent = {
      sessionID: task.parentSessionID,
      task: toSummary(task),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        logWarn("acp", `task listener failed: ${messageOf(error)}`);
      }
    }
  }

  private clearEmitTimer(taskID: string): void {
    const timer = this.emitTimers.get(taskID);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.emitTimers.delete(taskID);
  }

  private prune(parentSessionID: string): void {
    const sessionTasks = [...this.tasks.values()]
      .filter((t) => t.parentSessionID === parentSessionID && isTerminal(t.status))
      .sort((a, b) => a.updatedAt - b.updatedAt);

    let sessionTotal = [...this.tasks.values()].filter((t) => t.parentSessionID === parentSessionID).length;
    while (sessionTotal > MAX_SESSION_TASKS && sessionTasks.length > 0) {
      const oldest = sessionTasks.shift();
      if (oldest === undefined) break;
      this.clearEmitTimer(oldest.id);
      this.tasks.delete(oldest.id);
      sessionTotal -= 1;
    }

    if (this.tasks.size <= MAX_TOTAL_TASKS) return;
    const allTerminal = [...this.tasks.values()]
      .filter((t) => isTerminal(t.status))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (this.tasks.size > MAX_TOTAL_TASKS && allTerminal.length > 0) {
      const oldest = allTerminal.shift();
      if (oldest === undefined) break;
      this.clearEmitTimer(oldest.id);
      this.tasks.delete(oldest.id);
    }
  }
}

function toSummary(task: InternalTask): TaskSummaryView {
  return {
    id: task.id,
    parentSessionID: task.parentSessionID,
    agentID: task.agentID,
    agentName: task.agentName,
    description: task.description,
    ...(task.model === undefined ? {} : { model: task.model }),
    ...(task.thought === undefined ? {} : { thought: task.thought }),
    ...(task.mode === undefined ? {} : { mode: task.mode }),
    status: task.status,
    round: task.round,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.completedAt === undefined ? {} : { completedAt: task.completedAt }),
    ...(task.error === undefined ? {} : { error: task.error }),
  };
}

function toDetail(task: InternalTask): TaskDetailView {
  return {
    ...toSummary(task),
    ...(task.acpSessionID === undefined ? {} : { acpSessionID: task.acpSessionID }),
    entries: task.entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      text: entry.text,
      createdAt: entry.createdAt,
      ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
      ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
      ...(entry.toolTitle === undefined ? {} : { toolTitle: entry.toolTitle }),
      ...(entry.toolStatus === undefined ? {} : { toolStatus: entry.toolStatus }),
      ...(entry.toolOutput === undefined ? {} : { toolOutput: entry.toolOutput }),
    })),
  };
}

function isTerminal(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function mapToolStatus(status: string | null | undefined): "running" | "completed" | "error" {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "cancelled") return "error";
  return "running";
}

function blockText(block: ContentBlock): string {
  if (block.type === "text") return block.text;
  if (block.type === "resource" && "text" in block.resource) return block.resource.text;
  if (block.type === "resource_link") return `[${block.name}](${block.uri})`;
  return "";
}

function formatToolContent(content: readonly ToolCallContent[] | null | undefined): string {
  if (content == null || content.length === 0) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "content") {
      const text = blockText(item.content).trim();
      if (text.length > 0) parts.push(text);
    } else if (item.type === "diff") {
      parts.push(`diff: ${item.path}`);
    }
  }
  return parts.join("\n");
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("\n", " ");
}

function entryID(): string {
  return crypto.randomUUID().slice(0, 12);
}

function waitWithTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    void promise.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
