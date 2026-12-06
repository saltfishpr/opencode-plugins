import type { Plugin } from "@opencode/plugin";
import type { SessionContext, SessionIdle } from "@opencode/plugin/promise/session";
import { buildCoordinatorSystemPrompt, buildWorkerSystemPrompt, formatRosterInstructionEntry } from "./prompts.js";
import { SwarmStore } from "./store.js";
import {
  SWARM_INSTRUCTION_KEY,
  SWARM_TOOL_NAMES,
  formatModel,
  formatTimestamp,
  messageMatchesMember,
  parseMentions,
  parseModelInput,
  validateWorkerName,
  type BoardMessage,
  type MemberRecord,
  type ModelSpec,
  type SwarmRecord,
  type WorkerWorktree,
  type WorkspaceMode,
} from "./types.js";

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 10_000;
const STALL_CHECK_INTERVAL_MS = 30_000;
const STALL_IDLE_THRESHOLD_MS = 90_000;
const DEFAULT_READ_LIMIT = 20;

interface SessionLookup {
  readonly swarmID: string;
  readonly memberName: string;
}

interface CachedSessionState {
  model?: ModelSpec;
  agent?: string;
}

export interface AddWorkerInput {
  readonly name: string;
  readonly brief: string;
  readonly model?: string | ModelSpec;
  readonly agent?: string;
  readonly workspace?: WorkspaceMode;
}

export interface ReadBoardInput {
  readonly since?: number;
  readonly seqs?: readonly number[];
  readonly limit?: number;
}

export interface WaitBoardInput {
  readonly since: number;
  readonly mentionsOnly?: boolean;
}

function isSessionNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const msg = error.message.toLowerCase();
  return msg.includes("not found") || msg.includes("404") || msg.includes("does not exist");
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function toModelSpec(
  model: { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined,
): ModelSpec | undefined {
  if (!model) {
    return undefined;
  }
  return model.variant
    ? { providerID: model.providerID, id: model.id, variant: model.variant }
    : { providerID: model.providerID, id: model.id };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Process-wide swarm runtime shared across OpenCode locations (including isolated
 * worktree directories) with ref-counted lifecycle and a single host event stream.
 */
export class SwarmRuntime {
  private readonly store = new SwarmStore();
  private readonly swarms = new Map<string, SwarmRecord>();
  private readonly sessionIndex = new Map<string, SessionLookup>();
  private readonly sessionCache = new Map<string, CachedSessionState>();
  private readonly locations = new Set<Plugin.Context>();
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private eventLoopCtx?: Plugin.Context;
  private eventLoopAbort?: AbortController;
  private eventLoopPromise?: Promise<void>;
  private stallTimer?: ReturnType<typeof setInterval>;

  acquire(ctx: Plugin.Context): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const isFirst = this.locations.size === 0;
      this.locations.add(ctx);
      if (!isFirst) {
        return;
      }

      await this.restorePersistedSwarms(ctx);
      this.startEventLoop(ctx);
      this.stallTimer = setInterval(() => {
        void this.checkStalledSwarms().catch((error: unknown) => {
          console.warn(`[opencode-swarm] Stall check failed: ${formatError(error)}`);
        });
      }, STALL_CHECK_INTERVAL_MS);
      this.stallTimer.unref?.();
    });
  }

  release(ctx: Plugin.Context): Promise<void> {
    return this.enqueueLifecycle(async () => {
      this.locations.delete(ctx);

      if (this.locations.size === 0) {
        await this.stopEventLoop();
        if (this.stallTimer !== undefined) {
          clearInterval(this.stallTimer);
          this.stallTimer = undefined;
        }
        await this.store.flush();
        this.swarms.clear();
        this.sessionIndex.clear();
        this.sessionCache.clear();
        return;
      }

      if (this.eventLoopCtx === ctx) {
        await this.stopEventLoop();
        const nextCtx = this.getAnyContext();
        if (nextCtx) {
          this.startEventLoop(nextCtx);
        }
      }
    });
  }

  /** Activates swarm mode on the given session as coordinator (idempotent). */
  async activateSwarm(
    ctx: Plugin.Context,
    coordinatorSessionID: string,
    initialTask?: string,
    delivery: "steer" | "queue" = "steer",
  ): Promise<{ swarm: SwarmRecord; created: boolean }> {
    const existing = this.lookup(coordinatorSessionID);
    if (existing) {
      if (existing.member.role !== "coordinator") {
        throw new Error(
          `Session "${coordinatorSessionID}" is already worker "${existing.member.name}" in swarm "${existing.swarm.id}".`,
        );
      }
      if (initialTask && initialTask.trim().length > 0) {
        await ctx.session.synthetic({
          sessionID: coordinatorSessionID,
          text: `[swarm] Swarm mode is active. Task:\n\n${initialTask.trim()}`,
          description: "Swarm task",
          delivery,
          resume: true,
        });
      }
      return { swarm: existing.swarm, created: false };
    }

    const session = await ctx.session.get({ sessionID: coordinatorSessionID });
    const cached = this.sessionCache.get(coordinatorSessionID);
    const now = Date.now();
    const model = toModelSpec(session.model) ?? cached?.model;
    const agent = session.agent ?? cached?.agent;
    const directory = session.location.directory || ctx.location.directory;

    const coordinator: MemberRecord = {
      name: "coordinator",
      role: "coordinator",
      sessionID: coordinatorSessionID,
      owner: "coordinator",
      state: "waiting",
      ...(model ? { model } : {}),
      ...(agent ? { agent } : {}),
      workspace: "inherit",
      lastReadSeq: 0,
      lastWakeSeq: 0,
      pendingPermissions: [],
      createdAt: now,
      updatedAt: now,
    };

    const swarm: SwarmRecord = {
      version: 1,
      id: coordinatorSessionID,
      coordinatorSessionID,
      directory,
      ...(session.title ? { title: session.title } : {}),
      createdAt: now,
      updatedAt: now,
      lastBoardActivityAt: now,
      head: 0,
      members: { coordinator },
      messages: [],
    };

    this.swarms.set(swarm.id, swarm);
    this.sessionIndex.set(coordinatorSessionID, { swarmID: swarm.id, memberName: "coordinator" });
    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);

    const trimmedTask = initialTask?.trim() ?? "";
    const wakeupText =
      trimmedTask.length > 0
        ? `[swarm] Swarm mode activated. You are now the coordinator with tools \`swarm\`, \`post_message\`, \`read_board\`, and \`swarm_wait\`.\n\nUser task:\n${trimmedTask}`
        : '[swarm] Swarm mode activated. You are now the coordinator with tools `swarm`, `post_message`, `read_board`, and `swarm_wait`. Plan the work and spawn workers with `swarm({ action: "add", ... })` when ready.';

    await ctx.session.synthetic({
      sessionID: coordinatorSessionID,
      text: wakeupText,
      description: "Swarm mode activated",
      delivery,
      resume: true,
    });

    return { swarm, created: true };
  }

  async setTitle(ctx: Plugin.Context, callerSessionID: string, title: string): Promise<{ title: string }> {
    const { swarm, member } = this.requireMember(callerSessionID);
    if (member.role !== "coordinator") {
      throw new Error("Only the coordinator may set the swarm title.");
    }
    const cleaned = title.trim();
    if (!cleaned) {
      throw new Error("Title cannot be empty.");
    }
    swarm.title = cleaned;
    swarm.updatedAt = Date.now();
    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);
    return { title: cleaned };
  }

  getStatus(callerSessionID: string) {
    const { swarm, member } = this.requireMember(callerSessionID);
    const members = Object.values(swarm.members).map((entry) => ({
      name: entry.name,
      role: entry.role,
      owner: entry.owner,
      sessionID: entry.sessionID,
      state: entry.state,
      model: formatModel(entry.model),
      ...(entry.agent ? { agent: entry.agent } : {}),
      workspace: entry.workspace,
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      lastReadSeq: entry.lastReadSeq,
      ...(entry.lastPostSeq !== undefined ? { lastPostSeq: entry.lastPostSeq } : {}),
      ...(entry.parked ? { parked: entry.parked } : {}),
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
      pendingPermissions: entry.pendingPermissions,
    }));

    return {
      swarmID: swarm.id,
      title: swarm.title ?? null,
      you: member.name,
      head: swarm.head,
      members,
    };
  }

  async listModels(ctx: Plugin.Context) {
    const response = await ctx.model.list();
    return response.data
      .filter((model) => model.enabled)
      .map((model) => ({
        spec: `${model.providerID}/${model.id}`,
        providerID: model.providerID,
        id: model.id,
        name: model.name,
        status: model.status,
        variants: model.variants.map((variant) => variant.id),
      }));
  }

  async listAgents(ctx: Plugin.Context) {
    const response = await ctx.agent.list();
    return response.data
      .filter((agent) => !agent.hidden)
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        mode: agent.mode,
        ...(agent.description ? { description: agent.description } : {}),
      }));
  }

  async addWorker(ctx: Plugin.Context, callerSessionID: string, input: AddWorkerInput) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);

    const name = input.name.trim();
    const nameError = validateWorkerName(name);
    if (nameError) {
      throw new Error(nameError);
    }
    if (swarm.members[name]) {
      throw new Error(`A member named "${name}" already exists in this swarm (state: ${swarm.members[name].state}).`);
    }

    const brief = input.brief.trim();
    if (!brief) {
      throw new Error("Worker brief cannot be empty.");
    }

    const workspace: WorkspaceMode = input.workspace ?? "inherit";
    const resolvedModel = await this.resolveWorkerModel(ctx, swarm, caller, input.model);
    const resolvedAgent = await this.resolveWorkerAgent(ctx, swarm, caller, input.agent);
    const coordinatorSession = await ctx.session.get({ sessionID: swarm.coordinatorSessionID }).catch(() => undefined);

    let worktree: WorkerWorktree | undefined;
    if (workspace === "worktree") {
      const projectID = coordinatorSession?.projectID ?? ctx.location.project.id;
      const shortId = Math.random().toString(36).slice(2, 8);
      const created = await ctx.worktree.create({
        projectID,
        name: `swarm-${name}-${shortId}`,
        from: swarm.directory,
      });
      const vcs = await ctx.vcs.get({ location: { directory: created.directory } }).catch(() => undefined);
      const branch = vcs?.data.branch.current;
      worktree = {
        directory: created.directory,
        projectID,
        ...(branch ? { branch } : {}),
      };
    }

    let workerSession;
    try {
      workerSession = await ctx.session.create({
        parentID: swarm.coordinatorSessionID,
        title: `[swarm:${name}] ${swarm.title ?? "worker"}`,
        ...(resolvedAgent ? { agent: resolvedAgent } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        location: { directory: worktree ? worktree.directory : swarm.directory },
        ...(coordinatorSession?.permissions ? { permissions: coordinatorSession.permissions } : {}),
        metadata: {
          swarmID: swarm.id,
          swarmMember: name,
          swarmOwner: caller.name,
        },
      });
    } catch (error) {
      if (worktree) {
        await ctx.worktree
          .remove({
            projectID: worktree.projectID,
            directory: worktree.directory,
            force: true,
          })
          .catch(() => {});
      }
      throw error;
    }

    const now = Date.now();
    const workerRecord: MemberRecord = {
      name,
      role: "worker",
      sessionID: workerSession.id,
      owner: caller.name,
      state: "working",
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedAgent ? { agent: resolvedAgent } : {}),
      workspace,
      ...(worktree ? { worktree } : {}),
      lastReadSeq: 0,
      lastWakeSeq: 0,
      pendingPermissions: [],
      createdAt: now,
      updatedAt: now,
    };

    swarm.members[name] = workerRecord;
    this.sessionIndex.set(workerSession.id, { swarmID: swarm.id, memberName: name });

    const briefMessage = this.appendMessage(swarm, caller.name, `@${name} ${brief}`, "brief");
    caller.lastReadSeq = Math.max(caller.lastReadSeq, briefMessage.seq);
    caller.lastPostSeq = briefMessage.seq;
    workerRecord.lastWakeSeq = briefMessage.seq;

    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);

    const workspaceNote = worktree
      ? worktree.branch
        ? `\nWorkspace: isolated worktree at \`${worktree.directory}\` (branch \`${worktree.branch}\`).`
        : `\nWorkspace: isolated worktree at \`${worktree.directory}\`.`
      : `\nWorkspace: shared directory \`${swarm.directory}\`.`;

    const initialPrompt = [
      `You have just started as worker \`${name}\` (added by \`@${caller.name}\`).`,
      `Your assignment is recorded on the shared board as #${briefMessage.seq}:${workspaceNote}`,
      "",
      brief,
    ].join("\n");

    try {
      await ctx.session.synthetic({
        sessionID: workerSession.id,
        text: initialPrompt,
        description: `Swarm brief #${briefMessage.seq}`,
        delivery: "steer",
        resume: true,
        metadata: {
          type: "swarm_brief",
          swarmID: swarm.id,
          seq: briefMessage.seq,
        },
      });
    } catch (error) {
      workerRecord.state = "stopped";
      workerRecord.lastError = `Failed to start worker: ${formatError(error)}`;
      await this.store.save(ctx, swarm);
      throw error;
    }

    return {
      name,
      sessionID: workerSession.id,
      owner: caller.name,
      state: workerRecord.state,
      model: formatModel(workerRecord.model),
      ...(workerRecord.agent ? { agent: workerRecord.agent } : {}),
      workspace,
      ...(worktree ? { worktree } : {}),
      briefSeq: briefMessage.seq,
    };
  }

  async switchModel(
    ctx: Plugin.Context,
    callerSessionID: string,
    targetName: string | undefined,
    modelInput: string | ModelSpec,
  ) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);
    const resolvedTargetName = targetName?.trim() || caller.name;
    const target = swarm.members[resolvedTargetName];
    if (!target) {
      throw new Error(`Unknown swarm member "${resolvedTargetName}".`);
    }
    this.assertCanManage(caller, target, "switch model for", true);

    if (target.state === "killed") {
      throw new Error(`Cannot switch model for killed worker "${target.name}".`);
    }
    if (target.state === "working" && target.sessionID !== callerSessionID) {
      throw new Error(`Worker "${target.name}" is currently working. Wait until it is idle or interrupt it first.`);
    }

    const parsed = parseModelInput(modelInput);
    if (!parsed) {
      throw new Error(
        'Invalid model format. Use "providerID/modelID" (optional ":variant") or { providerID, id, variant? }.',
      );
    }

    await ctx.session.switchModel({
      sessionID: target.sessionID,
      model: parsed,
    });

    target.model = parsed;
    target.updatedAt = Date.now();
    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);

    return {
      name: target.name,
      model: formatModel(parsed),
    };
  }

  async interruptWorker(ctx: Plugin.Context, callerSessionID: string, targetName: string) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);
    const target = swarm.members[targetName.trim()];
    if (!target) {
      throw new Error(`Unknown swarm member "${targetName}".`);
    }
    this.assertCanManage(caller, target, "interrupt", false);
    if (target.state === "killed") {
      throw new Error(`Worker "${target.name}" is already killed.`);
    }

    const result = await ctx.session.interrupt({
      sessionID: target.sessionID,
      resume: false,
    });
    if (result.interrupted) {
      target.state = "waiting";
      target.updatedAt = Date.now();
      await this.store.save(ctx, swarm);
      await this.syncRosterInstructions(ctx, swarm);
    }

    return {
      name: target.name,
      interrupted: result.interrupted,
      state: target.state,
    };
  }

  async killWorker(ctx: Plugin.Context, callerSessionID: string, targetName: string) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);
    const target = swarm.members[targetName.trim()];
    if (!target) {
      throw new Error(`Unknown swarm member "${targetName}".`);
    }
    this.assertCanManage(caller, target, "kill", false);
    if (target.state === "killed") {
      return {
        name: target.name,
        state: "killed" as const,
        alreadyKilled: true,
      };
    }

    try {
      await ctx.session.remove({ sessionID: target.sessionID });
    } catch (error) {
      if (!isSessionNotFoundError(error)) {
        throw error;
      }
    }

    let worktreeRemoved = false;
    let worktreeWarning: string | undefined;
    if (target.worktree) {
      try {
        await ctx.worktree.remove({
          projectID: target.worktree.projectID,
          directory: target.worktree.directory,
          force: true,
        });
        worktreeRemoved = true;
      } catch (error) {
        const branchNote = target.worktree.branch ? ` (branch "${target.worktree.branch}")` : "";
        worktreeWarning = `Could not remove worktree "${target.worktree.directory}"${branchNote}: ${formatError(error)}`;
      }
    }

    const removedWorktree = target.worktree;
    target.state = "killed";
    target.parked = undefined;
    target.pendingPermissions = [];
    target.updatedAt = Date.now();
    this.sessionIndex.delete(target.sessionID);

    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);

    return {
      name: target.name,
      state: "killed" as const,
      ...(removedWorktree
        ? {
            worktreeDirectory: removedWorktree.directory,
            ...(removedWorktree.branch ? { worktreeBranch: removedWorktree.branch } : {}),
            worktreeRemoved,
          }
        : {}),
      ...(worktreeWarning ? { warning: worktreeWarning } : {}),
    };
  }

  async postMessage(ctx: Plugin.Context, callerSessionID: string, text: string) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);
    const cleaned = text.trim();
    if (!cleaned) {
      throw new Error("Message text cannot be empty.");
    }

    const message = this.appendMessage(swarm, caller.name, cleaned, "message");
    caller.lastReadSeq = Math.max(caller.lastReadSeq, message.seq);
    caller.lastPostSeq = message.seq;
    caller.parked = undefined;
    caller.updatedAt = Date.now();

    const targets = this.selectWakeTargets(swarm, caller.name, message);
    const woken: string[] = [];
    const failedWakes: string[] = [];

    for (const target of targets) {
      const ok = await this.wakeMember(ctx, swarm, target, [message]);
      if (ok) {
        woken.push(target.name);
      } else {
        failedWakes.push(target.name);
      }
    }

    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);

    return {
      status: "posted" as const,
      seq: message.seq,
      mentions: message.mentions,
      woken,
      ...(failedWakes.length > 0 ? { failedWakes } : {}),
    };
  }

  async readBoard(ctx: Plugin.Context, callerSessionID: string, input: ReadBoardInput) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);

    let selected: BoardMessage[];
    if (input.seqs && input.seqs.length > 0) {
      const wanted = new Set(input.seqs);
      selected = swarm.messages.filter((msg) => wanted.has(msg.seq));
    } else {
      const limit = Math.max(1, Math.min(input.limit ?? DEFAULT_READ_LIMIT, 200));
      if (input.since !== undefined) {
        selected = swarm.messages.filter((msg) => msg.seq > input.since!).slice(0, limit);
      } else {
        selected = swarm.messages.slice(-limit);
      }
    }

    const maxSeq = selected.reduce((acc, msg) => Math.max(acc, msg.seq), caller.lastReadSeq);
    if (maxSeq > caller.lastReadSeq) {
      caller.lastReadSeq = maxSeq;
      caller.updatedAt = Date.now();
      await this.store.save(ctx, swarm);
    }

    return {
      head: swarm.head,
      messages: selected,
    };
  }

  async waitBoard(ctx: Plugin.Context, callerSessionID: string, input: WaitBoardInput) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);
    const mentionsOnly = input.mentionsOnly ?? true;
    const since = Math.max(0, Math.floor(input.since));

    const unread = swarm.messages.filter((msg) => {
      if (msg.seq <= since) {
        return false;
      }
      if (msg.agent === caller.name) {
        return false;
      }
      return mentionsOnly ? messageMatchesMember(msg, caller.name) : true;
    });

    if (unread.length > 0) {
      const maxSeq = unread.reduce((acc, msg) => Math.max(acc, msg.seq), caller.lastReadSeq);
      caller.lastReadSeq = maxSeq;
      caller.lastWakeSeq = Math.max(caller.lastWakeSeq, maxSeq);
      caller.parked = undefined;
      caller.updatedAt = Date.now();
      await this.store.save(ctx, swarm);

      return {
        status: "messages" as const,
        head: swarm.head,
        messages: unread,
      };
    }

    caller.lastReadSeq = Math.max(caller.lastReadSeq, since);
    caller.parked = {
      since,
      mentionsOnly,
      parkedAt: Date.now(),
    };
    caller.updatedAt = Date.now();
    await this.store.save(ctx, swarm);
    await this.syncRosterInstructions(ctx, swarm);

    return {
      status: "parked" as const,
      since,
      mentionsOnly,
      head: swarm.head,
      instruction:
        "You are now parked. Stop calling tools and end your turn; you will be woken automatically when a matching board message arrives (0 tokens while waiting).",
    };
  }

  /** Hook handler for `ctx.session.hook("context")`. */
  handleContextHook(event: SessionContext): void {
    this.sessionCache.set(event.sessionID, {
      model: toModelSpec(event.model),
      agent: event.agent,
    });

    const entry = this.lookup(event.sessionID);
    if (!entry) {
      for (const toolName of SWARM_TOOL_NAMES) {
        delete event.tools[toolName];
      }
      return;
    }

    const { swarm, member } = entry;
    const model = toModelSpec(event.model);
    if (model) {
      member.model = model;
    }
    if (event.agent) {
      member.agent = event.agent;
    }

    const prompt =
      member.role === "coordinator" ? buildCoordinatorSystemPrompt(swarm) : buildWorkerSystemPrompt(swarm, member);
    event.system.push({ type: "text", text: prompt });
  }

  /** Hook handler for `ctx.session.hook("experimental.idle")`. */
  async handleIdleHook(ctx: Plugin.Context, event: SessionIdle): Promise<void> {
    const entry = this.lookup(event.sessionID);
    if (!entry) {
      return;
    }
    const { swarm, member } = entry;
    if (member.state === "killed") {
      return;
    }

    const cursor = Math.max(member.lastReadSeq, member.lastWakeSeq);
    const mentionsOnly = member.parked?.mentionsOnly ?? true;
    const missed = swarm.messages.filter((msg) => {
      if (msg.seq <= cursor || msg.agent === member.name) {
        return false;
      }
      return mentionsOnly ? messageMatchesMember(msg, member.name) : true;
    });

    if (missed.length === 0) {
      return;
    }

    await this.wakeMember(ctx, swarm, member, missed);
    await this.store.save(ctx, swarm);
  }

  /** Hook handler for `ctx.session.hook("fork")`. */
  async handleForkHook(ctx: Plugin.Context, sessionID: string): Promise<void> {
    await ctx.session.instructions.entry.remove({ sessionID, key: SWARM_INSTRUCTION_KEY }).catch(() => {});
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const pending = this.lifecycleQueue.then(operation);
    this.lifecycleQueue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private getAnyContext(): Plugin.Context | undefined {
    const first = this.locations.values().next();
    return first.done ? undefined : first.value;
  }

  private startEventLoop(ctx: Plugin.Context): void {
    const controller = new AbortController();
    this.eventLoopCtx = ctx;
    this.eventLoopAbort = controller;
    this.eventLoopPromise = this.runEventLoop(ctx, controller.signal);
  }

  private async stopEventLoop(): Promise<void> {
    this.eventLoopAbort?.abort();
    await this.eventLoopPromise;
    this.eventLoopAbort = undefined;
    this.eventLoopPromise = undefined;
    this.eventLoopCtx = undefined;
  }

  private lookup(sessionID: string): { swarm: SwarmRecord; member: MemberRecord } | undefined {
    const ref = this.sessionIndex.get(sessionID);
    if (!ref) {
      return undefined;
    }
    const swarm = this.swarms.get(ref.swarmID);
    if (!swarm) {
      return undefined;
    }
    const member = swarm.members[ref.memberName];
    if (!member) {
      return undefined;
    }
    return { swarm, member };
  }

  private requireMember(sessionID: string): { swarm: SwarmRecord; member: MemberRecord } {
    const found = this.lookup(sessionID);
    if (!found) {
      throw new Error("This session is not part of an active swarm. Run `/swarm` to start one.");
    }
    if (found.member.state === "killed") {
      throw new Error(`Member "${found.member.name}" has been killed.`);
    }
    return found;
  }

  private assertCanManage(caller: MemberRecord, target: MemberRecord, verb: string, allowSelf: boolean): void {
    if (target.sessionID === caller.sessionID) {
      if (allowSelf) {
        return;
      }
      throw new Error(`Cannot ${verb} yourself.`);
    }
    if (target.role === "coordinator") {
      throw new Error(`Cannot ${verb} the coordinator.`);
    }
    if (caller.role === "coordinator") {
      return;
    }
    if (target.owner !== caller.name) {
      throw new Error(
        `Worker "${caller.name}" may only ${verb} helpers it added (owner of "${target.name}" is "${target.owner}").`,
      );
    }
  }

  private async resolveWorkerModel(
    ctx: Plugin.Context,
    swarm: SwarmRecord,
    caller: MemberRecord,
    override?: string | ModelSpec,
  ): Promise<ModelSpec | undefined> {
    if (override !== undefined) {
      const parsed = parseModelInput(override);
      if (!parsed) {
        throw new Error(
          'Invalid model format. Use "providerID/modelID" (optional ":variant") or { providerID, id, variant? }.',
        );
      }
      return parsed;
    }

    if (caller.model) {
      return caller.model;
    }
    const coordinator = swarm.members.coordinator;
    if (coordinator?.model) {
      return coordinator.model;
    }

    const cached = this.sessionCache.get(caller.sessionID) ?? this.sessionCache.get(swarm.coordinatorSessionID);
    if (cached?.model) {
      return cached.model;
    }

    const session = await ctx.session.get({ sessionID: swarm.coordinatorSessionID }).catch(() => undefined);
    return toModelSpec(session?.model);
  }

  private async resolveWorkerAgent(
    ctx: Plugin.Context,
    swarm: SwarmRecord,
    caller: MemberRecord,
    override?: string,
  ): Promise<string | undefined> {
    if (override !== undefined && override.trim().length > 0) {
      return override.trim();
    }
    if (caller.agent) {
      return caller.agent;
    }
    const coordinator = swarm.members.coordinator;
    if (coordinator?.agent) {
      return coordinator.agent;
    }
    const cached = this.sessionCache.get(caller.sessionID) ?? this.sessionCache.get(swarm.coordinatorSessionID);
    if (cached?.agent) {
      return cached.agent;
    }
    const session = await ctx.session.get({ sessionID: swarm.coordinatorSessionID }).catch(() => undefined);
    return session?.agent;
  }

  private appendMessage(swarm: SwarmRecord, agent: string, text: string, kind: BoardMessage["kind"]): BoardMessage {
    const now = Date.now();
    const seq = swarm.head + 1;
    const message: BoardMessage = {
      seq,
      agent,
      text,
      time: formatTimestamp(now),
      kind,
      mentions: parseMentions(text),
    };
    swarm.head = seq;
    swarm.messages.push(message);
    swarm.updatedAt = now;
    swarm.lastBoardActivityAt = now;
    swarm.lastStallNotifiedAt = undefined;
    return message;
  }

  private selectWakeTargets(swarm: SwarmRecord, senderName: string, message: BoardMessage): MemberRecord[] {
    const targets: MemberRecord[] = [];
    for (const member of Object.values(swarm.members)) {
      if (member.name === senderName || member.state === "killed") {
        continue;
      }
      const isMentioned = messageMatchesMember(message, member.name);
      const isListeningToAll =
        member.parked !== undefined && !member.parked.mentionsOnly && message.seq > member.parked.since;
      if (isMentioned || isListeningToAll) {
        targets.push(member);
      }
    }
    return targets;
  }

  private async wakeMember(
    ctx: Plugin.Context,
    swarm: SwarmRecord,
    target: MemberRecord,
    messages: readonly BoardMessage[],
  ): Promise<boolean> {
    const latest = messages[messages.length - 1];
    if (!latest) {
      return false;
    }

    const summary = messages.map((msg) => `#${msg.seq} (${msg.agent} @ ${msg.time}):\n${msg.text}`).join("\n\n");

    const text = `[swarm] New board message(s) for @${target.name} (board head #${swarm.head}):\n\n${summary}\n\nUse \`read_board({ since: ${target.lastReadSeq} })\` if you need earlier context.`;
    const delivery: "steer" | "queue" = target.role === "coordinator" && target.state === "working" ? "queue" : "steer";

    try {
      await ctx.session.synthetic({
        sessionID: target.sessionID,
        text,
        description: `Swarm board #${latest.seq} from ${latest.agent}`,
        delivery,
        resume: true,
        metadata: {
          type: "swarm_board_wakeup",
          swarmID: swarm.id,
          seq: latest.seq,
        },
      });
      target.lastWakeSeq = Math.max(target.lastWakeSeq, latest.seq);
      target.parked = undefined;
      if (target.state === "stopped") {
        target.state = "working";
      }
      target.updatedAt = Date.now();
      return true;
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        target.state = "stopped";
        target.lastError = "Worker session no longer exists.";
      } else {
        target.lastError = `Failed to wake member: ${formatError(error)}`;
      }
      target.updatedAt = Date.now();
      return false;
    }
  }

  private async syncRosterInstructions(ctx: Plugin.Context, swarm: SwarmRecord): Promise<void> {
    const activeMembers = Object.values(swarm.members).filter((member) => member.state !== "killed");
    await Promise.all(
      activeMembers.map(async (member) => {
        try {
          await ctx.session.instructions.entry.put({
            sessionID: member.sessionID,
            key: SWARM_INSTRUCTION_KEY,
            value: formatRosterInstructionEntry(swarm, member.name),
          });
        } catch (error) {
          if (!isSessionNotFoundError(error)) {
            console.warn(
              `[opencode-swarm] Could not sync instructions for "${member.name}" (${member.sessionID}): ${formatError(error)}`,
            );
          }
        }
      }),
    );
  }

  private async restorePersistedSwarms(ctx: Plugin.Context): Promise<void> {
    const persisted = await this.store.loadAll(ctx).catch((error: unknown) => {
      console.warn(`[opencode-swarm] Could not load persisted swarms: ${formatError(error)}`);
      return [] as SwarmRecord[];
    });

    for (const swarm of persisted) {
      const coordinatorExists = await ctx.session
        .get({ sessionID: swarm.coordinatorSessionID })
        .then(() => true)
        .catch(() => false);
      if (!coordinatorExists) {
        await this.store.remove(ctx, swarm.coordinatorSessionID).catch(() => {});
        continue;
      }

      for (const member of Object.values(swarm.members)) {
        if (member.state === "killed") {
          continue;
        }
        if (member.role === "coordinator") {
          member.state = "waiting";
          member.pendingPermissions = [];
          this.sessionIndex.set(member.sessionID, { swarmID: swarm.id, memberName: member.name });
          continue;
        }

        const workerExists = await ctx.session
          .get({ sessionID: member.sessionID })
          .then(() => true)
          .catch(() => false);
        member.state = "stopped";
        member.pendingPermissions = [];
        if (workerExists) {
          this.sessionIndex.set(member.sessionID, { swarmID: swarm.id, memberName: member.name });
        } else {
          member.lastError = "Session not found after restart.";
        }
      }

      this.swarms.set(swarm.id, swarm);
      await this.store.save(ctx, swarm).catch(() => {});
    }
  }

  private async runEventLoop(ctx: Plugin.Context, signal: AbortSignal): Promise<void> {
    let backoffMs = INITIAL_RECONNECT_DELAY_MS;

    while (!signal.aborted) {
      try {
        const stream = ctx.event.subscribe({
          types: [
            "session.status",
            "session.idle",
            "session.execution.failed",
            "session.deleted",
            "permission.asked",
            "permission.replied",
          ],
          signal,
        });

        for await (const event of stream) {
          if (signal.aborted) {
            return;
          }
          backoffMs = INITIAL_RECONNECT_DELAY_MS;
          await this.handleHostEvent(ctx, event);
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        console.warn(`[opencode-swarm] Event stream disconnected; retrying in ${backoffMs}ms: ${formatError(error)}`);
      }

      if (signal.aborted) {
        return;
      }
      await delay(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  private async handleHostEvent(
    ctx: Plugin.Context,
    event: {
      readonly type: string;
      readonly data: Record<string, unknown>;
    },
  ): Promise<void> {
    const sessionID = typeof event.data.sessionID === "string" ? event.data.sessionID : undefined;
    if (!sessionID) {
      return;
    }

    const entry = this.lookup(sessionID);
    if (!entry) {
      return;
    }

    const { swarm, member } = entry;
    if (member.state === "killed") {
      return;
    }

    switch (event.type) {
      case "session.status": {
        const status = event.data.status as { type?: string } | undefined;
        const nextState = status?.type === "busy" || status?.type === "retry" ? "working" : "waiting";
        if (member.state !== nextState) {
          member.state = nextState;
          if (nextState === "working") {
            member.lastError = undefined;
          }
          member.updatedAt = Date.now();
          await this.store.save(ctx, swarm);
          await this.syncRosterInstructions(ctx, swarm);
        }
        break;
      }

      case "session.idle": {
        if (member.state !== "waiting") {
          member.state = "waiting";
          member.updatedAt = Date.now();
          await this.store.save(ctx, swarm);
          await this.syncRosterInstructions(ctx, swarm);
        }
        break;
      }

      case "session.execution.failed": {
        const err = event.data.error as { type?: string; message?: string } | undefined;
        const errMessage = err?.message ?? err?.type ?? "Unknown execution failure";
        member.state = "waiting";
        member.lastError = errMessage;
        member.updatedAt = Date.now();
        await this.store.save(ctx, swarm);
        await this.syncRosterInstructions(ctx, swarm);

        if (member.role === "worker") {
          await this.notifyCoordinator(
            ctx,
            swarm,
            `[swarm] [error] Worker \`${member.name}\` (session \`${member.sessionID}\`) execution failed: ${errMessage}`,
            `Worker ${member.name} failed`,
          );
        }
        break;
      }

      case "permission.asked": {
        if (member.role !== "worker") {
          return;
        }
        const id = String(event.data.id ?? "");
        const action = String(event.data.action ?? "unknown");
        const resources = Array.isArray(event.data.resources) ? event.data.resources.map((item) => String(item)) : [];
        const message = typeof event.data.message === "string" ? event.data.message : undefined;
        if (!id || member.pendingPermissions.some((item) => item.id === id)) {
          return;
        }

        member.pendingPermissions.push({
          id,
          action,
          resources,
          ...(message ? { message } : {}),
          askedAt: Date.now(),
        });
        member.updatedAt = Date.now();
        await this.store.save(ctx, swarm);
        await this.syncRosterInstructions(ctx, swarm);

        const resourceList = resources.length > 0 ? resources.join(", ") : "(none)";
        const details = message ? `\nReason: ${message}` : "";
        await this.notifyCoordinator(
          ctx,
          swarm,
          `[swarm] [permission] Worker \`${member.name}\` (session \`${member.sessionID}\`) is waiting for permission approval.\nAction: \`${action}\`\nResources: ${resourceList}${details}\n\nOpen the worker session to approve or deny, or interrupt/kill the worker if unintended.`,
          `Worker ${member.name} needs permission`,
        );
        break;
      }

      case "permission.replied": {
        if (member.role !== "worker") {
          return;
        }
        const requestID = String(event.data.requestID ?? "");
        const before = member.pendingPermissions.length;
        member.pendingPermissions = member.pendingPermissions.filter((item) => item.id !== requestID);
        if (member.pendingPermissions.length !== before) {
          member.updatedAt = Date.now();
          await this.store.save(ctx, swarm);
          await this.syncRosterInstructions(ctx, swarm);
        }
        break;
      }

      case "session.deleted": {
        if (member.role === "coordinator") {
          for (const item of Object.values(swarm.members)) {
            this.sessionIndex.delete(item.sessionID);
          }
          this.swarms.delete(swarm.id);
          await this.store.remove(ctx, swarm.coordinatorSessionID).catch(() => {});
        } else {
          member.state = "killed";
          member.parked = undefined;
          member.pendingPermissions = [];
          member.updatedAt = Date.now();
          this.sessionIndex.delete(member.sessionID);
          await this.store.save(ctx, swarm);
          await this.syncRosterInstructions(ctx, swarm);
        }
        break;
      }
    }
  }

  private async notifyCoordinator(
    ctx: Plugin.Context,
    swarm: SwarmRecord,
    text: string,
    description: string,
  ): Promise<void> {
    const coordinator = swarm.members.coordinator;
    if (!coordinator || coordinator.state === "killed") {
      return;
    }
    const delivery: "steer" | "queue" = coordinator.state === "working" ? "queue" : "steer";
    await ctx.session
      .synthetic({
        sessionID: coordinator.sessionID,
        text,
        description,
        delivery,
        resume: true,
        metadata: {
          type: "swarm_notice",
          swarmID: swarm.id,
        },
      })
      .catch((error: unknown) => {
        if (!isSessionNotFoundError(error)) {
          console.warn(`[opencode-swarm] Could not notify coordinator: ${formatError(error)}`);
        }
      });
  }

  private async checkStalledSwarms(): Promise<void> {
    const ctx = this.getAnyContext();
    if (!ctx) {
      return;
    }

    const now = Date.now();
    for (const swarm of this.swarms.values()) {
      const coordinator = swarm.members.coordinator;
      if (!coordinator || coordinator.state === "working" || coordinator.state === "killed") {
        continue;
      }

      const activeWorkers = Object.values(swarm.members).filter(
        (member) => member.role === "worker" && member.state !== "killed",
      );
      if (activeWorkers.length === 0) {
        continue;
      }
      if (activeWorkers.some((worker) => worker.state === "working")) {
        continue;
      }

      // Skip if coordinator already posted [done] after the latest worker activity.
      const lastCoordinatorPost = [...swarm.messages].reverse().find((msg) => msg.agent === "coordinator");
      if (
        lastCoordinatorPost &&
        lastCoordinatorPost.seq === swarm.head &&
        lastCoordinatorPost.text.includes("[done]")
      ) {
        continue;
      }

      if (now - swarm.lastBoardActivityAt < STALL_IDLE_THRESHOLD_MS) {
        continue;
      }
      if (swarm.lastStallNotifiedAt !== undefined && swarm.lastStallNotifiedAt >= swarm.lastBoardActivityAt) {
        continue;
      }

      swarm.lastStallNotifiedAt = now;
      await this.store.save(ctx, swarm);

      const idleSummary = activeWorkers
        .map((worker) => {
          const permNote =
            worker.pendingPermissions.length > 0 ? `, ${worker.pendingPermissions.length} pending permission(s)` : "";
          return `${worker.name} (${worker.state}${permNote})`;
        })
        .join(", ");

      await this.notifyCoordinator(
        ctx,
        swarm,
        `[swarm] [stall] All swarm members have been idle for over ${Math.round(STALL_IDLE_THRESHOLD_MS / 1000)}s (board head #${swarm.head}). Active workers: ${idleSummary}. Check \`swarm({ action: "status" })\` / \`read_board\`, wake a worker if needed, or kill finished workers.`,
        "Swarm stall detected",
      );
    }
  }
}
