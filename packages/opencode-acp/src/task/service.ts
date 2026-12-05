import type { PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { AcpCancelledError, AcpSessionBusyError, type AcpSession } from "../acp/index.js";
import { deferred, delay } from "../async.js";
import type { AgentConfig } from "../config.js";
import type { ElicitationBroker } from "../interaction/elicitation.js";
import type { PermissionBroker } from "../interaction/permission.js";
import type { AcpLocation } from "../location.js";
import { logWarn } from "../log.js";
import type { AgentStatus } from "../rpc.js";
import { type AgentConnection } from "../agent/connection.js";
import {
  catalogFailureOf,
  releaseSession,
  selectConfigOption,
  type Catalog,
  type CatalogFailure,
} from "../agent/catalog.js";
import type { AgentRegistry } from "../agent/registry.js";
import { restoreAcpSession } from "../agent/restore-session.js";
import { applySessionOptions } from "../agent/session-options.js";
import type { ReverseRequestDispatcher, ReverseRequestKind } from "../interaction/reverse-requests.js";
import {
  isActive,
  isTerminal,
  TaskRecordSchema,
  toSummary,
  type TaskChanged,
  type TaskRecord,
  type TaskStatus,
  type TaskSummary,
} from "./schema.js";

const TASK_KEY_PREFIX = "acp/task/v1/";
const INDEX_KEY_PREFIX = "acp/task-index/v1/";
const CANCEL_TIMEOUT_MS = 10_000;
const RESULT_LIMIT = 16_000;
const DELIVERY_ATTEMPTS = 3;

export class TaskError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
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
  readonly dispatcher: ReverseRequestDispatcher;
  readonly permission: PermissionBroker;
  readonly elicitation: ElicitationBroker;
  readonly trackSession: AcpLocation["trackSession"];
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
  readonly waiting: Record<ReverseRequestKind, number>;
}

/** Owns the tasks created by sessions in one location. */
export class TaskService {
  private readonly tasks = new Map<string, TaskRuntime>();
  private queue: Promise<void> = Promise.resolve();
  private emit: (event: TaskChanged) => void = () => {};
  private disposed = false;

  constructor(private readonly deps: TaskServiceDeps) {}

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
    const tracked = this.deps.trackSession(owner);
    const preparation = signal === undefined ? tracked.signal : AbortSignal.any([tracked.signal, signal]);
    let session: AcpSession | undefined;
    let client: Awaited<ReturnType<AgentConnection["ensureClient"]>> | undefined;
    let leased = false;
    let runtime: TaskRuntime | undefined;

    try {
      this.checkPreparation(preparation);
      const directory = await this.directoryOf(owner);
      this.checkPreparation(preparation);
      if (!connection.available) {
        throw new TaskError(
          connection.status(directory) === "missing"
            ? "The ACP agent executable was not found."
            : `The ACP agent "${agent.name}" is not available.`,
        );
      }
      if (!connection.lease()) {
        throw new TaskError(`The ACP agent "${agent.name}" is restarting; try again when its running tasks finish.`);
      }
      leased = true;

      const catalog = await connection.ensureCatalog(directory);
      this.checkPreparation(preparation);
      validateSelection(catalog, input.model, input.thinking);

      client = await connection.ensureClient();
      this.checkPreparation(preparation);
      session = await client.newSession({ cwd: directory });
      this.checkPreparation(preparation);
      let warning: string | undefined;
      try {
        warning = await applySessionOptions(session, agent, input.model, input.thinking);
      } catch (error) {
        throw error instanceof TaskError ? error : new TaskError(messageOf(error));
      }

      this.checkPreparation(preparation);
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

      runtime = {
        record,
        connection,
        session,
        text: "",
        counted: true,
        superseded: false,
        stopRequested: false,
        waiting: { approval: 0, input: 0 },
      };

      this.tasks.set(record.taskID, runtime);
      await this.enqueue(async () => {
        const ids = await this.readIndex(owner);
        if (!ids.includes(record.taskID)) {
          await this.deps.ctx.storage.set(INDEX_KEY_PREFIX + owner, [...ids, record.taskID]);
        }
        await this.deps.ctx.storage.set(TASK_KEY_PREFIX + record.taskID, record);
      });
      this.checkPreparation(tracked.signal);
      if (this.tasks.get(record.taskID) !== runtime) throw new TaskError("The task is no longer available.");
      this.emitChanged(record);
      this.startRound(runtime, input.instruction);

      return { task: toSummary(record), ...(warning === undefined ? {} : { warning }) };
    } catch (error) {
      if (runtime !== undefined && this.tasks.get(runtime.record.taskID) === runtime) {
        this.tasks.delete(runtime.record.taskID);
      }
      if (runtime === undefined ? leased : runtime.counted) {
        if (runtime !== undefined) runtime.counted = false;
        connection.release();
      }
      if (session !== undefined && client !== undefined) await releaseSession(client, session.sessionId);
      throw error;
    } finally {
      tracked.release();
    }
  }

  async stop(taskID: string): Promise<void> {
    if (this.disposed) throw new TaskError("The ACP task service is shutting down.");
    const runtime = await this.loadRuntime(taskID);
    if (runtime === undefined || this.tasks.get(taskID) !== runtime) throw new TaskError("Task not found.");
    if (isTerminal(runtime.record.status)) return;

    runtime.stopRequested = true;
    runtime.record.status = "stopping";
    runtime.record.updatedAt = Date.now();
    runtime.record.revision += 1;
    this.emitChanged(runtime.record);
    runtime.controller?.abort();

    const settled = runtime.settled;
    if (settled !== undefined) await waitFor(settled, CANCEL_TIMEOUT_MS);

    if (this.tasks.get(taskID) === runtime && !isTerminal(runtime.record.status)) {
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

    for (const runtime of this.tasks.values()) {
      runtime.superseded = true;
      runtime.controller?.abort();
      runtime.unregister?.();
      runtime.unlisten?.();

      if (!isTerminal(runtime.record.status)) {
        runtime.record.status = "interrupted";
        runtime.record.updatedAt = Date.now();
        runtime.record.revision += 1;
        void this.persist(runtime.record);
      }
      if (runtime.counted && runtime.connection !== undefined) {
        runtime.counted = false;
        runtime.connection.release();
      }
    }
    this.tasks.clear();
    await this.queue;
  }

  private async followUp(input: DelegateInput, sessionID: string, signal?: AbortSignal): Promise<DelegateResult> {
    const taskID = input.taskID!;
    const owner = await this.ownerOf(sessionID);
    const tracked = this.deps.trackSession(owner);
    const preparation = signal === undefined ? tracked.signal : AbortSignal.any([tracked.signal, signal]);

    try {
      const runtime = await this.loadRuntime(taskID, { owner, signal: preparation });
      this.checkPreparation(preparation);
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
      let leased = false;
      const acquireLease = (): void => {
        if (runtime.counted) return;
        if (!connection.lease()) {
          throw new TaskError(`The ACP agent "${agent.name}" is restarting; try again when its running tasks finish.`);
        }
        runtime.counted = true;
        leased = true;
        runtime.connection = connection;
      };
      let stoppedRound = false;

      try {
        acquireLease();
        const catalog = await connection.ensureCatalog(runtime.record.directory);
        this.checkPreparation(preparation);
        validateSelection(catalog, input.model, input.thinking);

        if (wasActive && isActive(runtime.record.status)) {
          await this.supersede(runtime);
          stoppedRound = true;
        } else {
          const settled = runtime.settled;
          if (settled !== undefined && !(await waitFor(settled, CANCEL_TIMEOUT_MS))) {
            throw new TaskError("The ACP task is busy finishing its previous round. Please try again.");
          }
        }
        this.checkPreparation(preparation);
        if (this.tasks.get(taskID) !== runtime) throw new TaskError("The task is no longer available.");
        acquireLease();
        await this.ensureSession(runtime, connection, preparation);
        this.checkPreparation(preparation);

        const session = runtime.session;
        if (session === undefined) throw new TaskError("The ACP session is not available.");

        if (input.model !== undefined) {
          await session.setModel(input.model);
          this.checkPreparation(preparation);
        }
        if (input.thinking !== undefined) {
          const option = selectConfigOption(session.getSnapshot().configOptions, "thought_level");
          if (option === undefined || !option.options.some((item) => item.value === input.thinking)) {
            throw new TaskError(`Thinking level "${input.thinking}" is not available for this model.`);
          }
          await session.setConfigOption(option.id, input.thinking);
        }

        this.checkPreparation(preparation);
        if (this.tasks.get(taskID) !== runtime) throw new TaskError("The task is no longer available.");

        const snapshot = session.getSnapshot();
        const modelOption = selectConfigOption(snapshot.configOptions, "model");
        runtime.record.model = modelOption?.currentValue || undefined;
        const thought = selectConfigOption(snapshot.configOptions, "thought_level");
        runtime.record.thinking = thought?.currentValue || undefined;

        this.startRound(runtime, input.instruction);
        return { task: toSummary(runtime.record) };
      } catch (error) {
        if (
          stoppedRound &&
          this.tasks.get(taskID) === runtime &&
          !this.disposed &&
          !isTerminal(runtime.record.status)
        ) {
          this.terminal(runtime, "failed", messageOf(error));
        }
        if ((leased || stoppedRound) && runtime.counted && runtime.connection !== undefined) {
          runtime.counted = false;
          runtime.connection.release();
        }
        throw error;
      }
    } finally {
      tracked.release();
    }
  }

  private async ensureSession(
    runtime: TaskRuntime,
    connection: AgentConnection,
    preparation: AbortSignal,
  ): Promise<void> {
    this.checkPreparation(preparation);
    const client = await connection.ensureClient();
    this.checkPreparation(preparation);
    const { taskID, acpSessionID, directory } = runtime.record;
    let session: AcpSession;
    try {
      session = await restoreAcpSession(client, { sessionId: acpSessionID, cwd: directory }, preparation);
    } catch (error) {
      this.checkPreparation(preparation);
      if (error instanceof AcpSessionBusyError) throw new TaskError(error.message, { cause: error });
      throw new TaskError("This ACP session can no longer be resumed. Start a new task instead.", { cause: error });
    }
    this.checkPreparation(preparation);
    if (this.tasks.get(taskID) !== runtime) throw new TaskError("The task is no longer available.");
    runtime.session = session;
  }

  private async supersede(runtime: TaskRuntime): Promise<void> {
    runtime.superseded = true;
    runtime.stopRequested = false;
    runtime.controller?.abort();

    const settled = runtime.settled;
    const stopped = settled === undefined ? true : await waitFor(settled, CANCEL_TIMEOUT_MS);
    if (this.tasks.get(runtime.record.taskID) !== runtime || this.disposed) {
      throw new TaskError("The task is no longer available.");
    }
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
    runtime.waiting.approval = 0;
    runtime.waiting.input = 0;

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

    runtime.unregister = this.deps.dispatcher.register(session.sessionId, {
      turn: {
        sessionID: record.sessionID,
        agentID: record.agentID,
        agentName: record.agentName,
        cwd: record.directory,
        signal: controller.signal,
        taskID: record.taskID,
        taskName: record.title,
        onWaiting: (kind) => this.updateWaiting(runtime, controller, kind, 1),
        onSettled: (kind) => this.updateWaiting(runtime, controller, kind, -1),
      },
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
    runtime.waiting.approval = 0;
    runtime.waiting.input = 0;

    runtime.unlisten?.();
    runtime.unlisten = undefined;
    runtime.unregister?.();
    runtime.unregister = undefined;

    if (runtime.counted && runtime.connection !== undefined) {
      runtime.counted = false;
      runtime.connection.release();
    }

    void this.persist(record);
    this.emitChanged(record);
    if (status !== "interrupted") void this.deliver(record);
  }

  private updateWaiting(
    runtime: TaskRuntime,
    controller: AbortController,
    kind: ReverseRequestKind,
    delta: 1 | -1,
  ): void {
    const record = runtime.record;
    if (
      this.tasks.get(record.taskID) !== runtime ||
      runtime.controller !== controller ||
      controller.signal.aborted ||
      runtime.stopRequested ||
      runtime.superseded ||
      isTerminal(record.status)
    )
      return;

    runtime.waiting[kind] += delta;
    const status =
      runtime.waiting.approval > 0 ? "waiting_approval" : runtime.waiting.input > 0 ? "waiting_input" : "running";
    if (record.status === status) return;

    record.status = status;
    record.updatedAt = Date.now();
    record.revision += 1;
    this.emitChanged(record);
  }

  private async deliver(record: TaskRecord): Promise<void> {
    if (record.deliveredAt !== undefined) return;

    const revision = record.revision;
    const status = record.status;
    const taskID = record.taskID;
    const agentName = record.agentName;
    const title = record.title;
    const body = truncate(record.result ?? record.error ?? "", RESULT_LIMIT);
    const headline = `[ACP task ${taskID} · ${agentName} · ${status}]`;
    const text = body.length === 0 ? headline : `${headline}\n${body}`;

    for (let attempt = 0; attempt < DELIVERY_ATTEMPTS; attempt += 1) {
      if (this.disposed || this.tasks.get(taskID)?.record !== record || record.revision !== revision) return;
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
        if (this.tasks.get(taskID)?.record === record && record.revision === revision && isTerminal(record.status)) {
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

  private async loadRuntime(
    taskID: string,
    preparation?: { readonly owner: string; readonly signal: AbortSignal },
  ): Promise<TaskRuntime | undefined> {
    const existing = this.tasks.get(taskID);
    if (existing !== undefined) return existing;

    await this.queue;
    this.checkPreparation(preparation?.signal);
    const record = await this.loadRecord(taskID);
    this.checkPreparation(preparation?.signal);
    const loaded = this.tasks.get(taskID);
    if (loaded !== undefined) return loaded;
    if (record === undefined) return undefined;
    if (preparation !== undefined && record.sessionID !== preparation.owner) {
      throw new TaskError("This task belongs to another session.");
    }

    const runtime: TaskRuntime = {
      record,
      text: "",
      counted: false,
      superseded: false,
      stopRequested: false,
      waiting: { approval: 0, input: 0 },
    };
    this.tasks.set(taskID, runtime);

    if (isActive(record.status) && record.runID !== this.deps.runID) {
      record.status = "interrupted";
      record.updatedAt = Date.now();
      record.revision += 1;
      await this.persist(record);
      this.checkPreparation(preparation?.signal);
      if (this.tasks.get(taskID) !== runtime) throw new TaskError("The task is no longer available.");
      this.emitChanged(record);
    }

    return runtime;
  }

  private checkPreparation(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.disposed) throw new TaskError("The ACP task service is shutting down.");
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

  async handleSessionDeleted(sessionID: string): Promise<void> {
    for (const [taskID, runtime] of this.tasks) {
      if (runtime.record.sessionID !== sessionID) continue;
      runtime.superseded = true;
      runtime.controller?.abort();
      runtime.unregister?.();
      runtime.unregister = undefined;
      runtime.unlisten?.();
      runtime.unlisten = undefined;
      if (runtime.counted && runtime.connection !== undefined) {
        runtime.counted = false;
        runtime.connection.release();
      }
      this.tasks.delete(taskID);
    }

    await this.enqueue(async () => {
      const ids = await this.readIndex(sessionID);
      for (const id of ids) await this.deps.ctx.storage.remove(TASK_KEY_PREFIX + id);
      await this.deps.ctx.storage.remove(INDEX_KEY_PREFIX + sessionID);
    });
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
