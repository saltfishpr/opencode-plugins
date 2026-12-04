import type { PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { AcpCancelledError, type AcpSession } from "../acp/index.js";
import { deferred, delay } from "../async.js";
import type { AgentConfig } from "../config.js";
import type { ElicitationBroker } from "../interaction/elicitation.js";
import type { PermissionBroker, ReverseRequestKind, TurnContext } from "../interaction/permission.js";
import { logWarn } from "../log.js";
import type { AgentStatus } from "../rpc.js";
import { type AgentConnection } from "./agent.js";
import { catalogFailureOf, releaseSession, selectConfigOption, type Catalog, type CatalogFailure } from "./catalog.js";
import type { AgentRegistry } from "./registry.js";
import type { ReverseRequestRouter } from "./router.js";
import {
  isActive,
  isTerminal,
  TaskRecordSchema,
  toSummary,
  type TaskChanged,
  type TaskRecord,
  type TaskStatus,
  type TaskSummary,
} from "./task.js";

const TASK_KEY_PREFIX = "acp/task/v1/";
const INDEX_KEY_PREFIX = "acp/task-index/v1/";
const CANCEL_TIMEOUT_MS = 10_000;
const RESULT_LIMIT = 16_000;
const DELIVERY_ATTEMPTS = 3;

export class TaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskError";
  }
}

export interface DelegateInput {
  readonly agent?: string;
  readonly instruction: string;
  readonly taskID?: string;
  readonly model?: string;
  readonly thinking?: string;
}

export interface DelegateResult {
  readonly task: TaskSummary;
  readonly warning?: string;
}

export interface AgentDescription {
  readonly id: string;
  readonly name: string;
  readonly status: AgentStatus;
  readonly failure?: CatalogFailure;
  readonly models: Array<{
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly thoughts: Array<{ readonly value: string; readonly name: string }>;
  }>;
  readonly modes: Array<{ readonly value: string; readonly name: string }>;
  readonly defaultMode?: string;
}

export interface TaskServiceDeps {
  readonly ctx: Plugin.Context;
  readonly directory: string;
  readonly runID: string;
  readonly agents: () => readonly AgentConfig[];
  readonly registry: AgentRegistry;
  readonly router: ReverseRequestRouter;
  readonly permission: PermissionBroker;
  readonly elicitation: ElicitationBroker;
}

interface TaskRuntime {
  readonly record: TaskRecord;
  connection?: AgentConnection;
  session?: AcpSession;
  controller?: AbortController;
  prompt?: Promise<PromptResponse>;
  settled?: Promise<void>;
  unregister?: () => void;
  unlisten?: () => void;
  text: string;
  counted: boolean;
  superseded: boolean;
  stopRequested: boolean;
  readonly waiting: Set<ReverseRequestKind>;
}

/** Owns the tasks created by sessions in one location. */
export class TaskService {
  private readonly tasks = new Map<string, TaskRuntime>();
  private readonly deleted = new AbortController();
  private queue: Promise<void> = Promise.resolve();
  private emit: (event: TaskChanged) => void = () => {};
  private disposed = false;

  constructor(private readonly deps: TaskServiceDeps) {
    this.watchDeletedSessions();
  }

  setEmitter(emit: (event: TaskChanged) => void): void {
    this.emit = emit;
  }

  async describeAgents(sessionID: string): Promise<{ agents: AgentDescription[]; tasks: TaskSummary[] }> {
    const owner = await this.ownerOf(sessionID);
    let directory = this.deps.directory;
    try {
      directory = (await this.deps.ctx.session.get({ sessionID: owner })).location.directory;
    } catch {
      // A task can still be listed with the location directory when the session
      // is already gone; delegation will fail separately.
    }

    const agents = await Promise.all(
      this.deps.agents().map(async (agent): Promise<AgentDescription> => {
        if (!agent.enabled) {
          return { id: agent.id, name: agent.name, status: "disabled", models: [], modes: [] };
        }

        const connection = this.deps.registry.connection(agent.id);
        if (connection === undefined) {
          return { id: agent.id, name: agent.name, status: "missing", models: [], modes: [] };
        }

        const status = connection.status(directory);
        if (status === "missing") {
          return { id: agent.id, name: agent.name, status, models: [], modes: [] };
        }

        try {
          const catalog = await connection.ensureCatalog(directory);
          return {
            id: agent.id,
            name: agent.name,
            status: "ready",
            models: catalog.models.map((model) => ({
              id: model.id,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
              thoughts: model.thoughts.map((thought) => ({ value: thought.value, name: thought.name })),
            })),
            modes: catalog.modes.map((mode) => ({ value: mode.value, name: mode.name })),
            ...(agent.defaultMode || catalog.defaultMode
              ? { defaultMode: agent.defaultMode || catalog.defaultMode }
              : {}),
          };
        } catch (error) {
          return {
            id: agent.id,
            name: agent.name,
            status: "failed",
            failure: catalogFailureOf(error),
            models: [],
            modes: [],
          };
        }
      }),
    );

    return { agents, tasks: await this.list(owner) };
  }

  async delegate(input: DelegateInput, sessionID: string, signal?: AbortSignal): Promise<DelegateResult> {
    if (this.disposed) throw new TaskError("The ACP task service is shutting down.");
    if (input.taskID !== undefined) return this.followUp(input, sessionID, signal);

    const agentID = input.agent;
    if (agentID === undefined || agentID.length === 0) {
      throw new TaskError("Pass an agent for a new task, or a taskID to follow up.");
    }

    const agent = this.deps.agents().find((item) => item.id === agentID);
    if (agent === undefined) throw new TaskError(`Unknown ACP agent "${agentID}".`);
    if (!agent.enabled) throw new TaskError(`The ACP agent "${agent.name}" is disabled.`);

    const connection = this.deps.registry.connection(agentID);
    if (connection === undefined) throw new TaskError(`The ACP agent "${agent.name}" is not available.`);

    const owner = await this.ownerOf(sessionID);
    const directory = await this.directoryOf(owner);
    if (!connection.available) {
      throw new TaskError(
        connection.status(directory) === "missing"
          ? "The ACP agent executable was not found."
          : `The ACP agent "${agent.name}" is not available.`,
      );
    }
    if (!connection.beginTask()) {
      throw new TaskError(`The ACP agent "${agent.name}" is restarting; try again when its running tasks finish.`);
    }

    let session: AcpSession | undefined;
    let client: Awaited<ReturnType<AgentConnection["ensureClient"]>> | undefined;

    try {
      const catalog = await connection.ensureCatalog(directory);
      checkAborted(signal);
      validateSelection(catalog, input.model, input.thinking);

      client = await connection.ensureClient();
      session = await client.newSession({ cwd: directory });
      checkAborted(signal);
      const warning = await applyOptions(session, agent, input.model, input.thinking);

      const now = Date.now();
      const record: TaskRecord = {
        taskID: taskID(),
        sessionID: owner,
        directory,
        agentID: agent.id,
        agentName: agent.name,
        acpSessionID: session.sessionId,
        title: titleOf(input.instruction),
        status: "starting",
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
        instruction: input.instruction,
        runID: this.deps.runID,
        createdAt: now,
        updatedAt: now,
        revision: 0,
      };

      const runtime: TaskRuntime = {
        record,
        connection,
        session,
        text: "",
        counted: true,
        superseded: false,
        stopRequested: false,
        waiting: new Set(),
      };

      this.tasks.set(record.taskID, runtime);
      await this.addIndex(owner, record.taskID);
      await this.persist(record);
      this.emitChanged(record);
      this.startRound(runtime, input.instruction);

      return { task: toSummary(record), ...(warning === undefined ? {} : { warning }) };
    } catch (error) {
      if (session !== undefined && client !== undefined) await releaseSession(client, session.sessionId);
      connection.endTask();
      throw error;
    }
  }

  async stop(taskID: string): Promise<void> {
    if (this.disposed) throw new TaskError("The ACP task service is shutting down.");
    const runtime = await this.loadRuntime(taskID);
    if (runtime === undefined) throw new TaskError("Task not found.");
    if (isTerminal(runtime.record.status)) return;

    runtime.stopRequested = true;
    runtime.record.status = "stopping";
    runtime.record.updatedAt = Date.now();
    runtime.record.revision += 1;
    this.emitChanged(runtime.record);
    runtime.controller?.abort();

    const settled = runtime.settled;
    if (settled !== undefined) await waitFor(settled, CANCEL_TIMEOUT_MS);

    if (!isTerminal(runtime.record.status)) {
      this.terminal(runtime, "cancelled", "The agent did not confirm cancellation in time.");
      // The agent may still be running this session; never reuse it for a follow-up.
      runtime.session = undefined;
    }
  }

  async list(sessionID: string): Promise<TaskSummary[]> {
    await this.queue;
    const ids = await this.readIndex(sessionID);
    const summaries: TaskSummary[] = [];

    for (const id of ids) {
      const runtime = this.tasks.get(id);
      const record = runtime?.record ?? (await this.loadRecord(id));
      if (record === undefined || record.sessionID !== sessionID) {
        await this.removeIndex(sessionID, id);
        continue;
      }

      if (runtime === undefined && isActive(record.status) && record.runID !== this.deps.runID) {
        record.status = "interrupted";
        record.updatedAt = Date.now();
        record.revision += 1;
        await this.persist(record);
        this.emitChanged(record);
      }

      summaries.push(toSummary(record));
    }

    return summaries.sort((a, b) => b.createdAt - a.createdAt);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.deleted.abort();

    for (const runtime of this.tasks.values()) {
      runtime.superseded = true;
      runtime.controller?.abort();
      runtime.unregister?.();
      runtime.unlisten?.();

      if (!isTerminal(runtime.record.status)) {
        runtime.record.status = "interrupted";
        runtime.record.updatedAt = Date.now();
        runtime.record.revision += 1;
        await this.persist(runtime.record);
      }
      if (runtime.counted && runtime.connection !== undefined) {
        runtime.counted = false;
        runtime.connection.endTask();
      }
    }
    this.tasks.clear();
    await this.queue;
  }

  private async followUp(input: DelegateInput, sessionID: string, signal?: AbortSignal): Promise<DelegateResult> {
    const taskID = input.taskID!;
    const owner = await this.ownerOf(sessionID);
    const runtime = await this.loadRuntime(taskID);
    if (runtime === undefined) throw new TaskError(`Unknown task "${taskID}".`);
    if (runtime.record.sessionID !== owner) throw new TaskError("This task belongs to another session.");
    if (input.agent !== undefined && input.agent !== runtime.record.agentID) {
      throw new TaskError(`Task "${taskID}" belongs to agent "${runtime.record.agentID}", not "${input.agent}".`);
    }

    const agent = this.deps.agents().find((item) => item.id === runtime.record.agentID);
    if (agent === undefined) throw new TaskError("The task's ACP agent was removed.");
    if (!agent.enabled) throw new TaskError(`The ACP agent "${agent.name}" is disabled.`);

    const connection = this.deps.registry.connection(agent.id);
    if (connection === undefined) throw new TaskError(`The ACP agent "${agent.name}" is not available.`);
    if (!connection.available) {
      throw new TaskError(
        connection.status(runtime.record.directory) === "missing"
          ? "The ACP agent executable was not found."
          : `The ACP agent "${agent.name}" is not available.`,
      );
    }

    const wasActive = isActive(runtime.record.status);
    if (!runtime.counted) {
      if (!connection.beginTask()) {
        throw new TaskError(`The ACP agent "${agent.name}" is restarting; try again when its running tasks finish.`);
      }
      runtime.counted = true;
    }
    runtime.connection = connection;
    let stoppedRound = false;

    try {
      const catalog = await connection.ensureCatalog(runtime.record.directory);
      checkAborted(signal);
      validateSelection(catalog, input.model, input.thinking);

      if (wasActive) {
        await this.supersede(runtime);
        stoppedRound = true;
      } else {
        await this.ensureSession(runtime, connection);
      }
      checkAborted(signal);

      const session = runtime.session;
      if (session === undefined) throw new TaskError("The ACP session is not available.");

      if (input.model !== undefined) await session.setModel(input.model);
      if (input.thinking !== undefined) {
        const option = selectConfigOption(session.getSnapshot().configOptions, "thought_level");
        if (option === undefined || !option.options.some((item) => item.value === input.thinking)) {
          throw new TaskError(`Thinking level "${input.thinking}" is not available for this model.`);
        }
        await session.setConfigOption(option.id, input.thinking);
      }

      const snapshot = session.getSnapshot();
      const modelOption = selectConfigOption(snapshot.configOptions, "model");
      runtime.record.model = modelOption?.currentValue || undefined;
      const thought = selectConfigOption(snapshot.configOptions, "thought_level");
      runtime.record.thinking = thought?.currentValue || undefined;

      this.startRound(runtime, input.instruction);
      return { task: toSummary(runtime.record) };
    } catch (error) {
      if (stoppedRound && !isTerminal(runtime.record.status)) {
        this.terminal(runtime, "failed", messageOf(error));
      }
      if (runtime.counted && runtime.connection !== undefined) {
        runtime.counted = false;
        runtime.connection.endTask();
      }
      throw error;
    }
  }

  private async ensureSession(runtime: TaskRuntime, connection: AgentConnection): Promise<void> {
    const live = runtime.session;
    if (live !== undefined && live.getSnapshot().lifecycle === "active") return;

    const client = await connection.ensureClient();
    const existing = client.getSession(runtime.record.acpSessionID);
    if (existing !== undefined && existing.getSnapshot().lifecycle === "active") {
      runtime.session = existing;
      return;
    }

    const capabilities = client.agentCapabilities?.sessionCapabilities;
    if (capabilities?.resume == null) {
      throw new TaskError("This ACP agent cannot resume a finished task. Start a new task instead.");
    }

    runtime.session = await client.resumeSession({
      sessionId: runtime.record.acpSessionID,
      cwd: runtime.record.directory,
    });
  }

  private async supersede(runtime: TaskRuntime): Promise<void> {
    runtime.superseded = true;
    runtime.stopRequested = false;
    runtime.controller?.abort();

    const settled = runtime.settled;
    const stopped = settled === undefined ? true : await waitFor(settled, CANCEL_TIMEOUT_MS);
    runtime.superseded = false;

    if (!stopped) {
      this.terminal(runtime, "failed", "The agent did not stop the current round in time.");
      runtime.session = undefined;
      throw new TaskError("The agent did not stop the current round in time.");
    }
  }

  private startRound(runtime: TaskRuntime, instruction: string): void {
    const session = runtime.session;
    if (session === undefined) throw new TaskError("The ACP session is not available.");

    const controller = new AbortController();
    runtime.controller = controller;
    runtime.text = "";
    runtime.superseded = false;
    runtime.stopRequested = false;
    runtime.waiting.clear();

    const record = runtime.record;
    record.instruction = instruction;
    record.status = "running";
    record.error = undefined;
    record.result = undefined;
    record.deliveredAt = undefined;
    record.updatedAt = Date.now();
    record.revision += 1;
    if (record.title.length === 0) record.title = titleOf(instruction);
    this.emitChanged(record);
    void this.persist(record);

    runtime.unlisten = session.subscribe((event) => {
      if (event.type === "update") {
        appendText(runtime, event.update);
        return;
      }
      if (event.type === "closed") controller.abort();
    });

    runtime.unregister = this.deps.router.register(session.sessionId, {
      turn: this.turnOf(runtime, controller.signal),
      permission: this.deps.permission,
      elicitation: this.deps.elicitation,
    });

    const settled = deferred<void>();
    runtime.settled = settled.promise;
    const prompt = session.prompt(instruction, { signal: controller.signal });
    runtime.prompt = prompt;

    void prompt
      .then(
        (response) => {
          if (!runtime.superseded) this.finish(runtime, response);
        },
        (error: unknown) => {
          if (!runtime.superseded) this.fail(runtime, error);
        },
      )
      .finally(() => {
        runtime.unlisten?.();
        runtime.unlisten = undefined;
        runtime.unregister?.();
        runtime.unregister = undefined;
        runtime.controller = undefined;
        runtime.prompt = undefined;
        settled.resolve();
      })
      .catch(() => {});
  }

  private finish(runtime: TaskRuntime, response: PromptResponse): void {
    if (runtime.stopRequested || response.stopReason === "cancelled") {
      this.terminal(runtime, "cancelled");
      return;
    }

    const note =
      response.stopReason === "end_turn" ? undefined : `The agent stopped with reason "${response.stopReason}".`;
    this.terminal(runtime, "completed", undefined, note);
  }

  private fail(runtime: TaskRuntime, error: unknown): void {
    if (runtime.stopRequested || error instanceof AcpCancelledError) {
      this.terminal(runtime, "cancelled");
      return;
    }
    this.terminal(runtime, "failed", messageOf(error));
  }

  private terminal(runtime: TaskRuntime, status: TaskStatus, error?: string, note?: string): void {
    const record = runtime.record;
    if (isTerminal(record.status)) return;

    record.status = status;
    record.error = error;
    const text = runtime.text.trim();
    record.result =
      status === "completed"
        ? [text || "(The agent returned no text.)", note].filter((value) => value !== undefined).join("\n\n")
        : [error, text].filter((value) => value !== undefined && value.length > 0).join("\n\n") || undefined;
    record.updatedAt = Date.now();
    record.revision += 1;
    runtime.waiting.clear();

    runtime.unlisten?.();
    runtime.unlisten = undefined;
    runtime.unregister?.();
    runtime.unregister = undefined;

    if (runtime.counted && runtime.connection !== undefined) {
      runtime.counted = false;
      runtime.connection.endTask();
    }

    void this.persist(record);
    this.emitChanged(record);
    if (status !== "interrupted") void this.deliver(record);
  }

  private turnOf(runtime: TaskRuntime, signal: AbortSignal): TurnContext {
    return {
      sessionID: runtime.record.sessionID,
      agentName: runtime.record.agentName,
      cwd: runtime.record.directory,
      signal,
      taskID: runtime.record.taskID,
      taskName: runtime.record.title,
      onWaiting: (kind) => this.setWaiting(runtime, kind),
      onSettled: (kind) => this.clearWaiting(runtime, kind),
    };
  }

  private setWaiting(runtime: TaskRuntime, kind: ReverseRequestKind): void {
    const record = runtime.record;
    if (isTerminal(record.status)) return;

    runtime.waiting.add(kind);
    const status = kind === "approval" ? "waiting_approval" : "waiting_input";
    if (record.status === status) return;

    record.status = status;
    record.updatedAt = Date.now();
    record.revision += 1;
    this.emitChanged(record);
  }

  private clearWaiting(runtime: TaskRuntime, kind: ReverseRequestKind): void {
    const record = runtime.record;
    runtime.waiting.delete(kind);
    if (runtime.waiting.size > 0 || isTerminal(record.status)) return;
    if (record.status !== "waiting_approval" && record.status !== "waiting_input") return;

    record.status = "running";
    record.updatedAt = Date.now();
    record.revision += 1;
    this.emitChanged(record);
  }

  private async deliver(record: TaskRecord): Promise<void> {
    if (record.deliveredAt !== undefined || this.disposed) return;

    const revision = record.revision;
    const status = record.status;
    const taskID = record.taskID;
    const agentName = record.agentName;
    const title = record.title;
    const body = truncate(record.result ?? record.error ?? "", RESULT_LIMIT);
    const headline = `[ACP task ${taskID} · ${agentName} · ${status}]`;
    const text = body.length === 0 ? headline : `${headline}\n${body}`;

    for (let attempt = 0; attempt < DELIVERY_ATTEMPTS; attempt += 1) {
      if (this.disposed) return;
      try {
        await this.deps.ctx.session.synthetic({
          id: `msg_acp_${taskID}_${revision}`,
          sessionID: record.sessionID,
          text,
          description: `${agentName} · ${title}`,
          metadata: {
            acp: { taskID, status, agentID: record.agentID },
          },
          delivery: "queue",
          resume: true,
        });
        // A follow-up can start another round while this message is in flight;
        // its terminal result must still be delivered.
        if (record.revision === revision && isTerminal(record.status)) {
          record.deliveredAt = Date.now();
          await this.persist(record);
        }
        return;
      } catch (error) {
        if (attempt + 1 >= DELIVERY_ATTEMPTS) {
          logWarn("acp", `could not deliver task ${taskID}: ${messageOf(error)}`);
          return;
        }
        await delay(1_000 * (attempt + 1));
      }
    }
  }

  private async loadRuntime(taskID: string): Promise<TaskRuntime | undefined> {
    const existing = this.tasks.get(taskID);
    if (existing !== undefined) return existing;

    let record = await this.loadRecord(taskID);
    if (record === undefined) return undefined;

    if (isActive(record.status) && record.runID !== this.deps.runID) {
      record.status = "interrupted";
      record.updatedAt = Date.now();
      record.revision += 1;
      await this.persist(record);
      this.emitChanged(record);
    }

    const runtime: TaskRuntime = {
      record,
      text: "",
      counted: false,
      superseded: false,
      stopRequested: false,
      waiting: new Set(),
    };
    this.tasks.set(taskID, runtime);
    return runtime;
  }

  private async directoryOf(sessionID: string): Promise<string> {
    const session = await this.deps.ctx.session.get({ sessionID });
    return session.location.directory;
  }

  /** Tasks belong to the root conversation, so subagent calls still surface on the main session. */
  private async ownerOf(sessionID: string): Promise<string> {
    let current = sessionID;
    const visited = new Set<string>();

    for (;;) {
      if (visited.has(current)) return current;
      visited.add(current);
      try {
        const session = await this.deps.ctx.session.get({ sessionID: current });
        if (session.parentID === undefined || session.parentID === null) return current;
        current = session.parentID;
      } catch {
        return current;
      }
    }
  }

  private emitChanged(record: TaskRecord): void {
    this.emit({
      taskID: record.taskID,
      sessionID: record.sessionID,
      directory: record.directory,
      status: record.status,
      revision: record.revision,
    });
  }

  private async loadRecord(taskID: string): Promise<TaskRecord | undefined> {
    const value = await this.deps.ctx.storage.get(TASK_KEY_PREFIX + taskID);
    if (value === undefined) return undefined;
    const parsed = TaskRecordSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }

  private persist(record: TaskRecord): Promise<void> {
    return this.enqueue(async () => {
      await this.deps.ctx.storage.set(TASK_KEY_PREFIX + record.taskID, record);
    }).catch((error: unknown) => {
      logWarn("acp", `could not persist task ${record.taskID}: ${messageOf(error)}`);
    });
  }

  private async readIndex(sessionID: string): Promise<string[]> {
    const value = await this.deps.ctx.storage.get(INDEX_KEY_PREFIX + sessionID);
    const parsed = z.array(z.string()).safeParse(value ?? []);
    return parsed.success ? parsed.data : [];
  }

  private addIndex(sessionID: string, taskID: string): Promise<void> {
    return this.enqueue(async () => {
      const ids = await this.readIndex(sessionID);
      if (ids.includes(taskID)) return;
      await this.deps.ctx.storage.set(INDEX_KEY_PREFIX + sessionID, [...ids, taskID]);
    }).catch((error: unknown) => {
      logWarn("acp", `could not index task ${taskID}: ${messageOf(error)}`);
    });
  }

  private removeIndex(sessionID: string, taskID: string): Promise<void> {
    return this.enqueue(async () => {
      const ids = await this.readIndex(sessionID);
      if (!ids.includes(taskID)) return;
      await this.deps.ctx.storage.set(
        INDEX_KEY_PREFIX + sessionID,
        ids.filter((id) => id !== taskID),
      );
    }).catch((error: unknown) => {
      logWarn("acp", `could not unindex task ${taskID}: ${messageOf(error)}`);
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private watchDeletedSessions(): void {
    void (async () => {
      try {
        for await (const event of this.deps.ctx.event.subscribe({
          types: ["session.deleted"],
          signal: this.deleted.signal,
        })) {
          if (this.disposed) return;
          try {
            await this.dropSession(event.data.sessionID);
          } catch (error) {
            logWarn("acp", `could not clear tasks for a deleted session: ${messageOf(error)}`);
          }
        }
      } catch {
        // The subscription is aborted on dispose.
      }
    })();
  }

  private async dropSession(sessionID: string): Promise<void> {
    for (const [taskID, runtime] of [...this.tasks]) {
      if (runtime.record.sessionID !== sessionID) continue;
      runtime.superseded = true;
      runtime.controller?.abort();
      runtime.unregister?.();
      runtime.unlisten?.();
      if (runtime.counted && runtime.connection !== undefined) {
        runtime.counted = false;
        runtime.connection.endTask();
      }
      this.tasks.delete(taskID);
    }

    await this.queue;
    const ids = await this.readIndex(sessionID);
    for (const id of ids) await this.deps.ctx.storage.remove(TASK_KEY_PREFIX + id);
    await this.deps.ctx.storage.remove(INDEX_KEY_PREFIX + sessionID);
  }
}

function appendText(runtime: TaskRuntime, update: SessionUpdate): void {
  if (update.sessionUpdate !== "agent_message_chunk") return;
  const content = update.content;
  if (content.type !== "text") return;
  runtime.text += content.text;
}

function validateSelection(catalog: Catalog, model?: string, thinking?: string): void {
  if (model === undefined && thinking === undefined) return;

  if (model !== undefined) {
    const entry = catalog.models.find((item) => item.id === model);
    if (entry === undefined) throw new TaskError(`The agent does not offer model "${model}".`);
  }

  if (thinking === undefined) return;
  const target =
    model === undefined
      ? catalog.models.find((item) => item.id === catalog.defaultModel)
      : catalog.models.find((item) => item.id === model);
  if (target === undefined)
    throw new TaskError("The agent did not report a default model to apply a thinking level to.");
  if (!target.thoughts.some((item) => item.value === thinking)) {
    throw new TaskError(`Model "${target.id}" does not offer thinking level "${thinking}".`);
  }
}

async function applyOptions(
  session: AcpSession,
  agent: AgentConfig,
  model?: string,
  thinking?: string,
): Promise<string | undefined> {
  if (model !== undefined) await session.setModel(model);
  if (thinking !== undefined) {
    const option = selectConfigOption(session.getSnapshot().configOptions, "thought_level");
    if (option === undefined || !option.options.some((item) => item.value === thinking)) {
      throw new TaskError(`Thinking level "${thinking}" is not available for this model.`);
    }
    await session.setConfigOption(option.id, thinking);
  }

  if (agent.defaultMode.length === 0) return undefined;
  const applied = await applyMode(session, agent.defaultMode);
  return applied ? undefined : `Mode "${agent.defaultMode}" is not available; the agent kept its own default.`;
}

async function applyMode(session: AcpSession, mode: string): Promise<boolean> {
  const snapshot = session.getSnapshot();
  if (snapshot.hasConfigOptions) {
    const option = selectConfigOption(snapshot.configOptions, "mode");
    if (option === undefined || !option.options.some((item) => item.value === mode)) return false;
    await session.setConfigOption(option.id, mode);
    return true;
  }

  if (snapshot.modes === null || !snapshot.modes.availableModes.some((item) => item.id === mode)) return false;
  await session.setMode(mode);
  return true;
}

function titleOf(instruction: string): string {
  const first = instruction
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (first === undefined) return "ACP task";
  return first.length > 80 ? `${first.slice(0, 77)}...` : first;
}

function taskID(): string {
  return `task_${crypto.randomUUID()}`;
}

function checkAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

function waitFor(promise: Promise<void>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true), delay(ms).then(() => false)]);
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const omitted = value.length - limit;
  return `${value.slice(0, limit)}\n\n[Truncated ${omitted} characters.]`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
