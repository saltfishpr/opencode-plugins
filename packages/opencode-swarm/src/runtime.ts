import type { Plugin } from "@opencode/plugin";
import type { SessionContext, SessionIdle } from "@opencode/plugin/promise/session";
import { buildCoordinatorSystemPrompt, buildWorkerSystemPrompt, formatRosterInstructionEntry } from "./prompts.js";
import { TelemetryStore, telemetryEvents, type HostEvent } from "./telemetry.js";
import { classify, nextAlert, waitingForUser, ESCALATE_MS, DORMANT_MS } from "./monitor.js";
import { SwarmStore } from "./store.js";
import {
  SWARM_INSTRUCTION_KEY,
  SWARM_TOOL_NAMES,
  formatModel,
  acknowledge,
  isMonitorResume,
  isUnread,
  formatTimestamp,
  messageMatchesMember,
  parseMentions,
  parseModelInput,
  validateWorkerName,
  type BoardMessage,
  type DeliveryRecord,
  type IncidentRecord,
  type MemberRecord,
  type MemberRole,
  type ModelSpec,
  type SwarmRecord,
  type WorkerWorktree,
  type WorkspaceMode,
} from "./types.js";

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 10_000;
const STALL_CHECK_INTERVAL_MS = 30_000;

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
  readonly role?: Exclude<MemberRole, "coordinator">;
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
  readonly status?: boolean;
}

export interface WaitBoardInput {
  readonly since: number;
  readonly mentionsOnly?: boolean;
}

function isSessionNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("_tag" in error)) return false;
  return error._tag === "SessionNotFoundError" || error._tag === "Session.NotFoundError";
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
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message;
  return String(error);
}

function messageTags(text: string) {
  const tag = /^(?:@[\w-]+[,:]?\s+)*\[(checkpoint|done|stall)\]/i.exec(text.trimStart())?.[1]?.toLowerCase();
  return tag ? [tag] : [];
}

function acceptDelivery(target: MemberRecord, record: DeliveryRecord) {
  record.state = "accepted";
  target.lastWakeSeq = Math.max(target.lastWakeSeq, record.seq);
  if (target.parked && target.parked.parkedAt <= (record.createdAt ?? 0) && target.parked.since < record.seq)
    target.parked = undefined;
  if (record.lastError && target.lastError === `Board #${record.seq}: ${record.lastError}`)
    target.lastError = undefined;
}

class SupersededAlert extends Error {}

/**
 * Process-wide swarm runtime shared across OpenCode locations (including isolated
 * worktree directories) with ref-counted lifecycle and a single host event stream.
 */
export class SwarmRuntime {
  private readonly telemetry = new TelemetryStore();
  private readonly store = new SwarmStore();
  private readonly swarms = new Map<string, SwarmRecord>();
  private readonly sessionIndex = new Map<string, SessionLookup>();
  private readonly sessionCache = new Map<string, CachedSessionState>();
  private readonly locations = new Set<Plugin.Context>();
  private readonly partial = new Set<string>();
  private readonly historyGaps = new Set<string>();
  private reconciling = false;
  private readonly eventIDs = new Set<string>();
  private readonly progress = new Map<string, { at: number; seq: number }>();
  private readonly permissionSnapshotAt = new Map<string, number>();
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private eventLoopCtx?: Plugin.Context;
  private eventLoopAbort?: AbortController;
  private eventLoopPromise?: Promise<void>;
  private stallTimer?: ReturnType<typeof setTimeout>;
  private monitorTickRunning = false;
  private readonly backgroundWrites = new Set<Promise<void>>();
  private track(operation: Promise<void>) {
    this.backgroundWrites.add(operation);
    void operation
      .catch((error) => console.warn(`[opencode-swarm] Background operation failed: ${formatError(error)}`))
      .finally(() => this.backgroundWrites.delete(operation));
  }

  acquire(ctx: Plugin.Context): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const isFirst = this.locations.size === 0;
      this.locations.add(ctx);
      if (!isFirst) {
        return;
      }

      const loaded = Promise.resolve().then(() => this.restorePersistedSwarms(ctx));
      this.startEventLoop(ctx, loaded);
      try {
        await loaded;
      } catch (error) {
        await this.stopEventLoop();
        this.locations.delete(ctx);
        throw error;
      }
      this.scheduleMonitor();
    });
  }

  release(ctx: Plugin.Context): Promise<void> {
    return this.enqueueLifecycle(async () => {
      this.locations.delete(ctx);

      if (this.locations.size === 0) {
        await this.stopEventLoop();
        if (this.stallTimer !== undefined) {
          clearTimeout(this.stallTimer);
          this.stallTimer = undefined;
        }
        await Promise.allSettled(this.backgroundWrites);
        await this.store.flush();
        this.swarms.clear();
        this.sessionIndex.clear();
        this.sessionCache.clear();
        this.telemetry.clear();
        this.partial.clear();
        this.historyGaps.clear();
        this.eventIDs.clear();
        this.progress.clear();
        this.permissionSnapshotAt.clear();
        return;
      }

      if (this.eventLoopCtx === ctx) {
        await this.stopEventLoop();
        const nextCtx = this.getAnyContext();
        if (nextCtx) {
          for (const id of this.swarms.keys()) this.historyGaps.add(id);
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
        await this.store.commit(ctx, existing.swarm, () => {
          const startedAt = Date.now();
          return (record) => {
            if (record.round?.status !== "closed") return;
            record.round = { id: `r${record.head + 1}`, status: "open", startSeq: record.head + 1, startedAt };
            record.monitor = { mode: "disabled" };
            this.refreshMonitor(record, true);
          };
        });
        this.scheduleMonitor();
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
    if (this.lookup(coordinatorSessionID)) return this.activateSwarm(ctx, coordinatorSessionID, initialTask, delivery);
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
      joinedAtSeq: 0,
      readThroughSeq: 0,
      postCount: 0,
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
      round: { id: "r1", status: "open", startSeq: 1, startedAt: now },
      monitor: { mode: "disabled" },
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
    return this.diagnose(callerSessionID).status;
  }

  private memberState(member: MemberRecord) {
    const telemetry = this.telemetry.get(member.sessionID);
    if (member.state !== "killed" && (telemetry?.backgroundCount || telemetry?.tools.size || telemetry?.retry))
      return "working";
    return member.state;
  }

  private diagnose(callerSessionID: string) {
    const { swarm, member } = this.requireMember(callerSessionID);
    const now = Date.now();
    const roster = Object.values(swarm.members);
    const unknownBackground = roster.some((member) => {
      const telemetry = this.telemetry.get(member.sessionID);
      return telemetry?.backgroundSnapshotMissing && telemetry.backgroundCount > 0;
    });
    const observability = this.reconciling
      ? "reconciling"
      : this.partial.has(swarm.id) || unknownBackground
        ? "partial"
        : "live";
    const round = swarm.round ?? { id: "r1", startSeq: 1, status: "open" as const };
    const newestFirst = [...swarm.messages].reverse();
    const members = roster.map((entry) => {
      const telemetry = this.telemetry.get(entry.sessionID);
      const backgroundCount = telemetry?.backgroundCount ?? 0;
      const state = this.memberState(entry);
      const addressed = newestFirst.find(
        (message) =>
          message.kind !== "system" &&
          swarm.members[message.agent]?.role !== "monitor" &&
          message.seq >= round.startSeq &&
          message.seq >= (entry.joinedAtSeq ?? 0) &&
          message.seq > (entry.lastPostSeq ?? 0) &&
          messageMatchesMember(message, entry.name),
      );
      const intent =
        addressed && swarm.deliveries?.find((item) => item.seq === addressed.seq && item.target === entry.name);
      const pendingAction =
        addressed && state !== "killed" && round.status === "open"
          ? {
              kind: "mention",
              target: entry.name,
              seq: addressed.seq,
              delivery: intent?.state ?? null,
              read: addressed.seq === entry.joinedAtSeq ? null : !isUnread(entry, addressed),
              progressObserved: (telemetry?.lastProgressAt ?? 0) > (addressed.createdAt ?? Infinity),
            }
          : null;
      const stuck = null as { reason: string; since: number; evidenceSeq: number } | null;
      return {
        name: entry.name,
        role: entry.role,
        owner: entry.owner,
        sessionID: entry.sessionID,
        state,
        paused: entry.paused ?? false,
        model: formatModel(entry.model),
        group: null,
        ...(entry.agent ? { agent: entry.agent } : {}),
        workspace: entry.workspace,
        ...(entry.worktree ? { worktree: entry.worktree } : {}),
        lastReadSeq: entry.lastReadSeq,
        readThroughSeq: entry.readThroughSeq ?? entry.lastReadSeq,
        joinedAtSeq: entry.joinedAtSeq ?? 0,
        unread: swarm.messages.filter((message) => isUnread(entry, message)).length,
        lastDeliveredSeq:
          swarm.deliveries?.reduce(
            (seq, item) => (item.target === entry.name && item.state === "accepted" ? Math.max(seq, item.seq) : seq),
            0,
          ) ?? 0,
        posts: entry.postCount ?? 0,
        lastPostSeq: entry.lastPostSeq,
        lastPostAt: entry.lastPostAt ?? null,
        parked: entry.parked,
        lastError: entry.lastError,
        pendingPermissions: entry.pendingPermissions,
        stepsObserved: telemetry?.stepsObserved ?? 0,
        activity: telemetry?.activity ?? null,
        activityKind: telemetry?.activityKind ?? null,
        activityAgeSec: telemetry?.activityUpdatedAt
          ? Math.max(0, Math.floor((now - telemetry.activityUpdatedAt) / 1000))
          : null,
        activityUpdatedAt: telemetry?.activityUpdatedAt ?? 0,
        backgroundCount,
        stuck,
        failure: telemetry?.failure ?? null,
        retry: telemetry?.retry ?? null,
        usage: telemetry?.usage ?? null,
        pendingAction,
        historyPartial: this.historyGaps.has(swarm.id) || !!telemetry?.partial,
      };
    });
    const summary = {
      taskWorkers: members.filter((entry) => entry.role === "worker" && entry.state !== "killed").length,
      working: 0,
      waiting: 0,
      stopped: 0,
      killed: 0,
      waitingForUser: waitingForUser(swarm),
      stalled: false,
      idleSinceMs: Math.max(
        0,
        now -
          Math.max(round.startedAt ?? 0, swarm.lastBoardActivityAt, ...members.map((entry) => entry.activityUpdatedAt)),
      ),
      observability,
    };
    for (const member of members) summary[member.state]++;
    const status = {
      swarmID: swarm.id,
      title: swarm.title ?? null,
      you: member.name,
      head: swarm.head,
      round,
      summary,
      incidents: swarm.incidents ?? [],
      monitor: swarm.monitor ?? { mode: "disabled" },
      open_board: null,
      deliveries: swarm.deliveries ?? [],
      members,
    };
    const candidates = classify(swarm, status);
    summary.stalled =
      candidates.length > 0 ||
      (observability === "live" &&
        round.status === "open" &&
        members.some(
          (entry) =>
            entry.state !== "killed" &&
            (entry.pendingPermissions.length > 0 || (entry.failure && entry.failure.at >= (round.startedAt ?? 0))),
        ));
    for (const alert of candidates) {
      if (!/^#\d+$/.test(alert.evidence)) continue;
      const actor = members.find((entry) => entry.name === alert.target);
      if (actor && !actor.stuck)
        actor.stuck = {
          reason: alert.cause,
          since: now - summary.idleSinceMs,
          evidenceSeq: Number(alert.evidence.slice(1)),
        };
    }
    return { status, candidates };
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
      role: input.role ?? "worker",
      sessionID: workerSession.id,
      owner: caller.name,
      state: "working",
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedAgent ? { agent: resolvedAgent } : {}),
      workspace,
      ...(worktree ? { worktree } : {}),
      joinedAtSeq: 0,
      readThroughSeq: 0,
      postCount: 0,
      lastReadSeq: 0,
      lastWakeSeq: 0,
      pendingPermissions: [],
      createdAt: now,
      updatedAt: now,
    };

    const { message: briefMessage, deliveries } = await this.commitMessage(
      ctx,
      swarm,
      caller.name,
      `@${name} ${brief}`,
      "brief",
      workerRecord,
    ).catch(async (error) => {
      await ctx.session.remove({ sessionID: workerRecord.sessionID });
      if (worktree)
        await ctx.worktree.remove({ projectID: worktree.projectID, directory: worktree.directory, force: true });
      throw error;
    });
    await this.syncRosterInstructions(ctx, swarm);
    await this.sendDelivery(ctx, swarm, briefMessage, deliveries[0]!);
    if (deliveries[0]?.state === "failed") {
      workerRecord.state = "stopped";
      await this.store.save(ctx, swarm);
      await this.tickMonitor(ctx, swarm);
      throw new Error(deliveries[0].lastError);
    }

    return {
      name,
      sessionID: workerSession.id,
      owner: caller.name,
      state: workerRecord.state,
      role: workerRecord.role,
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
    if (this.memberState(target) === "working" && target.sessionID !== callerSessionID) {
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
      target.paused = true;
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
    this.refreshMonitor(swarm, false);
    this.scheduleMonitor();
    target.parked = undefined;
    target.pendingPermissions = [];
    target.updatedAt = Date.now();
    this.forgetSession(target.sessionID);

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

    const { message, deliveries } = await this.commitMessage(ctx, swarm, caller.name, cleaned, "message");
    this.track(this.dispatch(ctx, swarm, message, deliveries));
    return {
      status: "posted",
      seq: message.seq,
      mentions: message.mentions,
      tags: message.tags,
      deliveries: deliveries.map(({ target, state }) => ({ target, state })),
    };
  }

  private async dispatch(ctx: Plugin.Context, swarm: SwarmRecord, message: BoardMessage, deliveries: DeliveryRecord[]) {
    for (const delivery of deliveries) await this.sendDelivery(ctx, swarm, message, delivery);
    await this.syncRosterInstructions(ctx, swarm);
    if (message.kind !== "system" && deliveries.some((item) => item.state === "failed"))
      await this.tickMonitor(ctx, swarm);
  }

  async readBoard(ctx: Plugin.Context, callerSessionID: string, input: ReadBoardInput) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);

    let selected: BoardMessage[];
    if (input.seqs) {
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

    if (
      selected.some(
        (message) => isUnread(caller, message) || (message.agent === caller.name && message.seq > caller.lastReadSeq),
      )
    ) {
      await this.store.commit(ctx, swarm, () => (record) => {
        acknowledge(record.members[caller.name], record.messages, selected);
      });
    }

    return {
      head: swarm.head,
      messages: selected,
      ...(input.status ? { statusTable: this.getStatus(callerSessionID).members } : {}),
      readThroughSeq: caller.lastReadSeq,
    };
  }

  async waitBoard(ctx: Plugin.Context, callerSessionID: string, input: WaitBoardInput) {
    const { swarm, member: caller } = this.requireMember(callerSessionID);
    const mentionsOnly = input.mentionsOnly ?? true;
    const since = Math.max(0, Math.floor(input.since));

    // Serialize parking with target selection: a concurrent post either returns here or owns a wake.
    let unread!: BoardMessage[];
    await this.store.commit(ctx, swarm, () => {
      unread = swarm.messages.filter(
        (msg) => msg.seq > since && isUnread(caller, msg) && (!mentionsOnly || messageMatchesMember(msg, caller.name)),
      );
      const parkedAt = Date.now();
      return (record) => {
        const member = record.members[caller.name];
        if (unread.length) {
          acknowledge(member, record.messages, unread);
          member.lastWakeSeq = Math.max(member.lastWakeSeq, unread.at(-1)!.seq);
          member.parked = undefined;
        } else member.parked = { since, mentionsOnly, parkedAt };
        member.updatedAt = parkedAt;
      };
    });

    if (unread.length > 0) {
      return {
        status: "messages" as const,
        head: swarm.head,
        messages: unread,
        readThroughSeq: caller.lastReadSeq,
      };
    }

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

    this.telemetry.background(event);
    if (this.reconciling || this.partial.has(swarm.id)) return;
    // A committed intent owns the wake; idle hooks must not replay failed or uncertain commands.
    for (const delivery of swarm.deliveries ?? []) {
      if (delivery.target !== member.name || delivery.state !== "pending") continue;
      const message = swarm.messages.find((item) => item.seq === delivery.seq);
      if (message) await this.sendDelivery(ctx, swarm, message, delivery);
    }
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

  private startEventLoop(ctx: Plugin.Context, loaded = Promise.resolve()): void {
    const controller = new AbortController();
    this.eventLoopCtx = ctx;
    this.eventLoopAbort = controller;
    this.eventLoopPromise = this.runEventLoop(ctx, controller.signal, loaded);
  }

  private async stopEventLoop(): Promise<void> {
    this.eventLoopAbort?.abort();
    await this.eventLoopPromise;
    this.eventLoopAbort = undefined;
    this.eventLoopPromise = undefined;
    this.eventLoopCtx = undefined;
  }

  private forgetSession(sessionID: string) {
    this.telemetry.clear(sessionID);
    this.progress.delete(sessionID);
    this.permissionSnapshotAt.delete(sessionID);
    this.sessionCache.delete(sessionID);
    this.sessionIndex.delete(sessionID);
  }

  private async removeSwarm(ctx: Plugin.Context, swarm: SwarmRecord) {
    await this.store.remove(ctx, swarm);
    for (const member of Object.values(swarm.members)) this.forgetSession(member.sessionID);
    this.swarms.delete(swarm.id);
    this.partial.delete(swarm.id);
    this.historyGaps.delete(swarm.id);
    this.scheduleMonitor();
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

  private async commitMessage(
    ctx: Plugin.Context,
    swarm: SwarmRecord,
    agent: string,
    text: string,
    kind: BoardMessage["kind"],
    join?: MemberRecord,
    notice?: { recipient: string; incident: IncidentRecord },
  ) {
    let message!: BoardMessage;
    let deliveries!: DeliveryRecord[];
    await this.store.commit(ctx, swarm, () => {
      if (join && swarm.members[join.name]) throw new Error(`Member already exists: ${join.name}`);
      const now = Date.now();
      if (notice) {
        const current = nextAlert(swarm, this.diagnose(swarm.coordinatorSessionID).candidates, now);
        if (current?.incident.key !== notice.incident.key || current.incident.alertCount !== notice.incident.alertCount)
          throw new SupersededAlert();
      }
      const seq = swarm.head + 1;
      message = {
        seq,
        agent,
        text,
        time: formatTimestamp(now),
        createdAt: now,
        kind,
        tags: messageTags(text),
        mentions: notice ? [notice.recipient] : parseMentions(text),
      };
      const targets = notice
        ? [swarm.members[notice.recipient]]
        : join
          ? [join]
          : this.selectWakeTargets(swarm, agent, message);
      deliveries = targets.map((target) => ({
        seq,
        target: target.name,
        syntheticID: `msg_swarm_${swarm.id}_${seq}_${target.name}`,
        state: "pending",
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      }));
      return (record) => {
        record.head = seq;
        record.messages.push(message);
        (record.deliveries ??= []).push(...deliveries);
        record.updatedAt = now;
        if (notice) {
          record.incidents = [
            ...(record.incidents ?? []).filter((item) => item.key !== notice.incident.key),
            notice.incident,
          ];
          return;
        }
        if (record.members[agent]?.role !== "monitor") record.lastBoardActivityAt = now;
        record.round ??= { id: "r1", startSeq: 1, status: "open", startedAt: record.createdAt };
        if (agent === "coordinator" && kind === "message" && message.tags?.includes("done") && !message.mentions.length)
          record.round.status = "closed";
        for (const target of targets) if (record.members[target.name]) record.members[target.name].paused = false;
        if (join) {
          join.joinedAtSeq = join.readThroughSeq = join.lastReadSeq = seq;
          record.members[join.name] = join;
          if (record === swarm) this.sessionIndex.set(join.sessionID, { swarmID: swarm.id, memberName: join.name });
        }
        const author = record.members[agent];
        if (author) {
          author.postCount = (author.postCount ?? 0) + 1;
          author.lastPostAt = now;
          author.lastPostSeq = seq;
          author.parked = undefined;
          author.updatedAt = now;
        }
        const resume = kind === "message" && isMonitorResume(text);
        if (resume && record.round.status === "open") (record.monitor ??= { mode: "active" }).resumedAt = now;
        this.refreshMonitor(
          record,
          !!join || resume || (author?.role !== "monitor" && (message.mentions.length > 0 || !!message.tags?.length)),
        );
      };
    });
    this.scheduleMonitor();
    return { message, deliveries };
  }

  private selectWakeTargets(swarm: SwarmRecord, senderName: string, message: BoardMessage): MemberRecord[] {
    if (message.kind === "message" && isMonitorResume(message.text)) return [];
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

  private async sendDelivery(ctx: Plugin.Context, swarm: SwarmRecord, message: BoardMessage, record: DeliveryRecord) {
    const target = swarm.members[record.target];
    if (record.state !== "pending") return;
    if (
      !target ||
      target.state === "killed" ||
      (message.kind === "system" && (swarm.round?.status === "closed" || message.seq < (swarm.round?.startSeq ?? 1)))
    ) {
      record.state = "failed";
      record.lastError = "Target or round is no longer active";
      record.updatedAt = Date.now();
      await this.store.save(ctx, swarm);
      return;
    }
    record.state = "sending";
    record.attempts++;
    record.updatedAt = Date.now();
    try {
      await this.store.save(ctx, swarm);
    } catch (error) {
      record.state = "pending";
      record.attempts--;
      record.lastError = formatError(error);
      throw error;
    }
    try {
      const receipt = await ctx.session.synthetic({
        sessionID: target.sessionID,
        id: record.syntheticID,
        text: `[swarm] Board #${message.seq} from ${message.agent}:\n${message.text}`,
        description: `Swarm ${message.kind} #${message.seq}`,
        delivery: message.kind !== "brief" && this.memberState(target) === "working" ? "queue" : "steer",
        resume: true,
        metadata: {
          type: message.kind === "brief" ? "swarm_brief" : "swarm_board_wakeup",
          swarmID: swarm.id,
          seq: message.seq,
        },
      });
      if (receipt.id !== record.syntheticID || receipt.sessionID !== target.sessionID) {
        if (!record.inboxEvent) record.state = "uncertain";
        record.lastError = "Synthetic receipt does not match the committed target and ID";
      } else if (!record.inboxEvent) acceptDelivery(target, record);
    } catch (error) {
      const errorMessage = formatError(error);
      if (!record.inboxEvent) {
        record.state = "failed";
        target.lastError = `Board #${record.seq}: ${errorMessage}`;
      }
      if (record.inboxEvent !== "session.inbox.cancelled") record.lastError = errorMessage;
    }
    record.updatedAt = Date.now();
    await this.store.save(ctx, swarm);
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
    for (const swarm of await this.store.loadAll(ctx)) {
      this.historyGaps.add(swarm.id);
      for (const [index, post] of swarm.messages.entries()) {
        if (!post.tags || post.createdAt === undefined)
          swarm.messages[index] = {
            ...post,
            tags: post.tags ?? messageTags(post.text),
            createdAt: post.createdAt ?? Date.parse(post.time.replace(" ", "T") + "Z"),
          };
      }
      if (!swarm.round) {
        const lastClose = [...swarm.messages]
          .reverse()
          .find(
            (post) =>
              post.kind === "message" &&
              post.agent === "coordinator" &&
              post.tags?.includes("done") &&
              !post.mentions.length,
          );
        const nextBrief = lastClose && swarm.messages.find((post) => post.seq > lastClose.seq && post.kind === "brief");
        swarm.round = {
          id: nextBrief ? `r${nextBrief.seq}` : "r1",
          startSeq: nextBrief?.seq ?? 1,
          startedAt: nextBrief?.createdAt ?? swarm.createdAt,
          status: lastClose && !nextBrief ? "closed" : "open",
        };
      }
      for (const item of swarm.deliveries ?? []) if (item.state === "sending") item.state = "uncertain";
      for (const member of Object.values(swarm.members)) {
        member.readThroughSeq ??= member.lastReadSeq;
        member.joinedAtSeq ??= 0;
        member.postCount ??= swarm.messages.filter((message) => message.agent === member.name).length;
        member.lastPostAt ??= swarm.messages.find((message) => message.seq === member.lastPostSeq)?.createdAt;
      }
      this.refreshMonitor(swarm, false);
      this.swarms.set(swarm.id, swarm);
      for (const member of Object.values(swarm.members))
        if (member.state !== "killed")
          this.sessionIndex.set(member.sessionID, { swarmID: swarm.id, memberName: member.name });
      await this.store.save(ctx, swarm);
    }
  }

  private async reconcile(ctx: Plugin.Context, swarm: SwarmRecord, signal: AbortSignal) {
    let incomplete = false;
    for (const member of Object.values(swarm.members)) {
      if (member.state === "killed" || signal.aborted) continue;
      const sessionID = member.sessionID;
      const options = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
      try {
        const session = await ctx.session.get({ sessionID }, options());
        const last = this.progress.get(sessionID);
        this.progress.set(sessionID, {
          at: Math.max(last?.at ?? 0, session.time.busy ?? 0, session.time.idle ?? 0),
          seq: last?.seq ?? -1,
        });
        member.model = toModelSpec(session.model);
        member.agent = session.agent;
        if ((session.time.busy ?? 0) > (session.time.idle ?? 0)) member.state = "working";
        else {
          await ctx.session.wait({ sessionID }, options());
          member.state = "waiting";
          this.telemetry.reconcileIdle(sessionID, session.time.busy ?? 0);
        }
      } catch (error) {
        if (isSessionNotFoundError(error)) {
          if (member.role === "coordinator") {
            await this.removeSwarm(ctx, swarm);
            return;
          }
          member.state = "killed";
          this.forgetSession(sessionID);
          continue;
        }
        incomplete = true;
      }
      try {
        const queriedAt = Date.now();
        const pending = await ctx.permission.list({ sessionID }, options());
        this.permissionSnapshotAt.set(sessionID, queriedAt);
        member.pendingPermissions = pending.map(({ id, action, resources, message }) => ({
          id,
          action,
          resources,
          message,
          askedAt: member.pendingPermissions.find((item) => item.id === id)?.askedAt ?? Date.now(),
        }));
      } catch {
        incomplete = true;
      }
    }
    if (incomplete) this.partial.add(swarm.id);
    else this.partial.delete(swarm.id);
    this.refreshMonitor(swarm, false);
    await this.store.save(ctx, swarm);
  }

  private async runEventLoop(ctx: Plugin.Context, signal: AbortSignal, loaded: Promise<void>): Promise<void> {
    let backoffMs = INITIAL_RECONNECT_DELAY_MS;

    while (!signal.aborted) {
      this.reconciling = true;
      const connection = new AbortController();
      try {
        const stream = ctx.event.subscribe({
          types: [
            "session.inbox.enqueued",
            "session.inbox.delivered",
            "session.inbox.delivery.changed",
            "session.inbox.cancelled",
            ...telemetryEvents,
            "session.deleted",
            "permission.asked",
            "permission.replied",
          ],
          signal: AbortSignal.any([signal, connection.signal]),
        });
        let buffer: HostEvent[] | undefined = [];
        let disconnected = false;
        const consume = (async () => {
          for await (const event of stream) {
            if (signal.aborted) return;
            backoffMs = INITIAL_RECONNECT_DELAY_MS;
            if (buffer) buffer.push(event);
            else await this.handleHostEvent(ctx, event);
          }
        })().finally(() => {
          disconnected = true;
          this.reconciling = true;
        });
        void consume.catch(() => {});
        try {
          await loaded;
          for (const swarm of this.swarms.values()) await this.reconcile(ctx, swarm, signal);
          for (const event of buffer) if (!signal.aborted) await this.handleHostEvent(ctx, event);
          buffer = undefined;
          if (!signal.aborted && !disconnected) {
            this.reconciling = false;
            for (const swarm of this.swarms.values()) {
              if (this.partial.has(swarm.id)) continue;
              for (const item of swarm.deliveries ?? []) {
                if (item.state !== "pending") continue;
                const message = swarm.messages.find((post) => post.seq === item.seq);
                if (message) await this.sendDelivery(ctx, swarm, message, item);
              }
              await this.tickMonitor(ctx, swarm);
            }
            this.scheduleMonitor();
          }
          await consume;
        } finally {
          connection.abort();
          await consume.catch(() => {});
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
      this.reconciling = true;
      for (const id of this.swarms.keys()) this.historyGaps.add(id);
      await delay(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  private async handleHostEvent(ctx: Plugin.Context, event: HostEvent): Promise<void> {
    const sessionID = "sessionID" in event.data ? event.data.sessionID : undefined;
    if (!sessionID) {
      return;
    }

    if (
      event.type === "session.shell.ended" ||
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    ) {
      this.telemetry.finishDescendant(event);
    }
    const entry = this.lookup(sessionID);
    if (!entry) {
      return;
    }

    const { swarm, member } = entry;
    if (member.state === "killed") {
      return;
    }

    if (this.eventIDs.has(event.id)) return;
    this.eventIDs.add(event.id);
    while (this.eventIDs.size > 8192) this.eventIDs.delete(this.eventIDs.values().next().value!);
    if (/^session\.(execution|step|tool|reasoning|idle|status|shell|retry)\b/.test(event.type)) {
      const durable = "durable" in event ? event.durable : undefined;
      const last = this.progress.get(sessionID);
      if (last && (event.created < last.at || (durable && durable.seq <= last.seq))) {
        this.historyGaps.add(swarm.id);
        return;
      }
      this.progress.set(sessionID, { at: event.created, seq: durable?.seq ?? last?.seq ?? -1 });
    }
    this.telemetry.observe(event);
    switch (event.type) {
      case "session.step.started":
        member.state = "working";
        member.lastError = undefined;
        break;
      case "session.model.selected":
        member.model = toModelSpec(event.data.model);
        break;
      case "session.agent.selected":
        member.agent = event.data.agent;
        break;
      case "session.execution.started": {
        const cleared = member.paused || member.lastError !== undefined;
        member.paused = false;
        member.state = "working";
        member.lastError = undefined;
        if (cleared) await this.store.save(ctx, swarm);
        break;
      }
      case "session.execution.succeeded":
      case "session.execution.interrupted":
        member.state = "waiting";
        if (event.type === "session.execution.interrupted" && event.data.reason === "user") {
          member.paused = true;
          await this.store.save(ctx, swarm);
        }
        break;
      case "session.inbox.enqueued":
      case "session.inbox.delivered":
      case "session.inbox.delivery.changed":
      case "session.inbox.cancelled": {
        const record = swarm.deliveries?.find(
          (item) => item.target === member.name && item.syntheticID === event.data.inboxID,
        );
        if (!record || (event.durable && (record.inboxSeq ?? -1) >= event.durable.seq)) break;
        record.inboxEvent = event.type;
        record.inboxSeq = event.durable?.seq;
        if (event.type === "session.inbox.cancelled") {
          record.state = "failed";
          record.lastError = "Inbox item cancelled";
        } else acceptDelivery(member, record);
        record.updatedAt = Date.now();
        await this.store.save(ctx, swarm);
        if (event.type === "session.inbox.cancelled") await this.tickMonitor(ctx, swarm);
        break;
      }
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

        await this.tickMonitor(ctx, swarm);
        break;
      }

      case "permission.asked": {
        if (
          event.created < (this.permissionSnapshotAt.get(sessionID) ?? 0) ||
          this.eventIDs.has(`replied:${event.data.id}`)
        )
          break;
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
          askedAt: event.created,
        });
        member.updatedAt = Date.now();
        await this.store.save(ctx, swarm);
        await this.syncRosterInstructions(ctx, swarm);

        await this.tickMonitor(ctx, swarm);
        break;
      }

      case "permission.replied": {
        const requestID = String(event.data.requestID ?? "");
        this.eventIDs.add(`replied:${requestID}`);
        const before = member.pendingPermissions.length;
        member.pendingPermissions = member.pendingPermissions.filter((item) => item.id !== requestID);
        if (member.pendingPermissions.length !== before) {
          this.refreshMonitor(swarm, true);
          this.scheduleMonitor();
          member.updatedAt = Date.now();
          await this.store.save(ctx, swarm);
          await this.syncRosterInstructions(ctx, swarm);
        }
        break;
      }

      case "session.deleted": {
        if (member.role === "coordinator") {
          await this.removeSwarm(ctx, swarm);
        } else {
          member.state = "killed";
          member.parked = undefined;
          member.pendingPermissions = [];
          member.updatedAt = Date.now();
          this.forgetSession(member.sessionID);
          this.refreshMonitor(swarm, false);
          await this.store.save(ctx, swarm);
          await this.syncRosterInstructions(ctx, swarm);
        }
        this.scheduleMonitor();
        break;
      }
    }
  }

  private refreshMonitor(swarm: SwarmRecord, wake: boolean) {
    const members = Object.values(swarm.members).filter((member) => member.state !== "killed");
    const count = members.filter((member) => member.role === "worker").length;
    const explicit = members.find((member) => member.role === "monitor");
    const monitor = (swarm.monitor ??= { mode: "disabled" });
    monitor.memberName = explicit?.name;
    if (swarm.round?.status === "closed") monitor.mode = "closed";
    else if (!count) monitor.mode = "dormant";
    else if (count < 2 && !explicit && !monitor.resumedAt) monitor.mode = "disabled";
    else if (wake || monitor.mode !== "dormant") monitor.mode = "active";
  }

  async resumeMonitor(ctx: Plugin.Context, sessionID: string) {
    const { swarm, member } = this.requireMember(sessionID);
    if (member.role !== "coordinator") throw new Error("Only the coordinator may resume the monitor.");
    if (swarm.round?.status === "closed") throw new Error("Start a new round with /swarm <task>.");
    (swarm.monitor ??= { mode: "active" }).resumedAt = Date.now();
    this.refreshMonitor(swarm, true);
    if (this.partial.has(swarm.id))
      await this.enqueueLifecycle(async () => {
        await this.stopEventLoop();
        const current = this.getAnyContext();
        if (current) this.startEventLoop(current);
      });
    await this.store.save(ctx, swarm);
    this.scheduleMonitor();
    return swarm.monitor;
  }

  private scheduleMonitor() {
    if (!this.locations.size || ![...this.swarms.values()].some((s) => s.monitor?.mode === "active")) {
      clearTimeout(this.stallTimer);
      this.stallTimer = undefined;
      return;
    }
    if (this.stallTimer || this.monitorTickRunning) return;
    const tick = async () => {
      this.stallTimer = undefined;
      this.monitorTickRunning = true;
      try {
        const ctx = this.getAnyContext();
        if (!ctx) return;
        for (const swarm of this.swarms.values()) {
          if (swarm.monitor?.mode === "active") await this.tickMonitor(ctx, swarm);
        }
      } finally {
        this.monitorTickRunning = false;
        this.scheduleMonitor();
      }
    };
    this.stallTimer = setTimeout(() => this.track(tick()), STALL_CHECK_INTERVAL_MS);
    this.stallTimer.unref?.();
  }

  private async tickMonitor(ctx: Plugin.Context, swarm: SwarmRecord) {
    if (
      this.reconciling ||
      this.partial.has(swarm.id) ||
      swarm.round?.status === "closed" ||
      !this.swarms.has(swarm.id)
    )
      return;
    this.refreshMonitor(swarm, false);
    const monitor = swarm.monitor!;
    const now = Date.now();
    monitor.lastTickAt = now;
    const { status, candidates } = this.diagnose(swarm.coordinatorSessionID);
    if (status.summary.observability !== "live") return;
    const notice = nextAlert(swarm, candidates, now);
    if (notice) {
      const { incident, recipient } = notice;
      const committed = await this.commitMessage(
        ctx,
        swarm,
        "swarm:monitor",
        `@${recipient} [stall] ${incident.cause}: ${incident.detail}`,
        "system",
        undefined,
        notice,
      ).catch((error) => {
        if (!(error instanceof SupersededAlert)) throw error;
      });
      if (committed) await this.dispatch(ctx, swarm, committed.message, committed.deliveries);
    } else if (
      monitor.mode === "active" &&
      !status.summary.working &&
      !candidates.some((alert) => nextAlert(swarm, [alert], now + ESCALATE_MS)) &&
      now -
        Math.max(
          swarm.lastBoardActivityAt,
          status.round.startedAt ?? 0,
          monitor.resumedAt ?? 0,
          ...status.members.map((m) => m.activityUpdatedAt),
        ) >=
        DORMANT_MS
    ) {
      monitor.mode = "dormant";
      this.scheduleMonitor();
      await this.store.save(ctx, swarm);
    }
  }
}
