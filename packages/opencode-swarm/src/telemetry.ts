import type { Plugin } from "@opencode/plugin";
import type { SessionIdle } from "@opencode/plugin/promise/session";

export type HostEvent =
  ReturnType<Plugin.Context["event"]["subscribe"]> extends AsyncIterable<infer Event> ? Event : never;
export const telemetryEvents = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.reasoning.started",
  "session.reasoning.ended",
  "session.shell.started",
  "session.shell.ended",
  "session.retry.scheduled",
  "session.usage.updated",
  "session.model.selected",
  "session.agent.selected",
  "session.status",
  "session.idle",
] as const;

function failure(
  event: Extract<
    HostEvent,
    { type: "session.execution.failed" | "session.step.failed" | "session.tool.failed" | "session.retry.scheduled" }
  >,
) {
  const { type, message, status, retryAfterMs, response } = event.data.error;
  let code: unknown;
  if (response?.body && response.body.length <= 16_384) {
    try {
      const payload = JSON.parse(response.body);
      code = payload?.error?.code ?? payload?.error?.type ?? payload?.code;
    } catch {
      /* Provider responses may be plain text. */
    }
  }
  const hardQuota = /^(?:insufficient_quota|quota_exhausted|resource_exhausted|billing_hard_limit(?:_reached)?)$/i;
  const kind =
    hardQuota.test(type) || (typeof code === "string" && hardQuota.test(code))
      ? "quota"
      : status === 429
        ? "rate_limit"
        : status === 401 || status === 403
          ? "auth"
          : status === 503
            ? "capacity"
            : "execution";
  return { kind, message: message.slice(0, 240), status, retryAfterMs, at: event.created, eventID: event.id };
}

class MemberTelemetry {
  stepsObserved = 0;
  activityUpdatedAt = 0;
  lastProgressAt = 0;
  idle?: boolean;
  partial = false;
  readonly tools = new Map<string, string>();
  readonly shells = new Set<string>();
  readonly backgroundJobs = new Set<string>();
  backgroundAt = 0;
  backgroundSnapshotMissing = false;
  retry?: { attempt: number; nextAt: number; message: string; kind?: string };
  usageAt = 0;
  usage?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; costUsd: number };
  terminalFailure?: ReturnType<typeof failure>;
  lastToolFailed?: ReturnType<typeof failure>;

  get backgroundCount() {
    return this.shells.size + this.backgroundJobs.size;
  }
  get activityKind() {
    if (this.retry) return "retry";
    if (this.tools.size) return "tool";
    if (this.shells.size) return "shell";
    if (this.backgroundJobs.size) return "background";
    return this.idle === undefined ? null : this.idle ? "idle" : "thinking";
  }
  get activity() {
    return [...this.tools.values()].at(-1) ?? this.activityKind;
  }
  get failure() {
    return (
      this.terminalFailure ??
      (this.idle &&
      !this.backgroundCount &&
      !this.tools.size &&
      this.lastToolFailed &&
      Date.now() - this.lastToolFailed.at >= 60_000
        ? this.lastToolFailed
        : undefined)
    );
  }
}

export class TelemetryStore {
  private readonly sessions = new Map<string, MemberTelemetry>();
  get(id: string) {
    return this.sessions.get(id);
  }
  clear(id?: string) {
    if (id) this.sessions.delete(id);
    else this.sessions.clear();
  }
  private ensure(id: string) {
    let state = this.sessions.get(id);
    if (!state) {
      state = new MemberTelemetry();
      this.sessions.set(id, state);
    }
    return state;
  }
  background(event: SessionIdle) {
    const state = this.ensure(event.sessionID);
    const before = state.backgroundCount;
    state.backgroundAt = Date.now();
    state.backgroundSnapshotMissing = false;
    state.shells.clear();
    state.backgroundJobs.clear();
    for (const job of event.background) {
      if (job.kind === "shell") state.shells.add(job.shellID);
      else
        state.backgroundJobs.add(
          job.kind === "subagent" ? job.childSessionID : job.kind === "codemode" ? job.jobID : job.path,
        );
    }
    if (before !== state.backgroundCount) state.activityUpdatedAt = state.backgroundAt;
  }
  finishDescendant(
    event: Extract<
      HostEvent,
      {
        type:
          | "session.shell.ended"
          | "session.execution.succeeded"
          | "session.execution.interrupted"
          | "session.execution.failed";
      }
    >,
  ) {
    for (const [sessionID, state] of this.sessions) {
      if (
        event.created < state.backgroundAt ||
        (event.type !== "session.shell.ended" && sessionID === event.data.sessionID)
      )
        continue;
      const removed =
        event.type === "session.shell.ended"
          ? state.shells.delete(event.data.shell.id)
          : state.backgroundJobs.delete(event.data.sessionID);
      if (removed) state.activityUpdatedAt = Math.max(state.activityUpdatedAt, event.created);
    }
  }
  reconcileIdle(sessionID: string, busyAt: number) {
    const state = this.sessions.get(sessionID);
    if (!state) return;
    state.tools.clear();
    state.retry = undefined;
    state.idle = true;
    // session.wait confirms foreground idle but cannot enumerate surviving background jobs.
    state.backgroundSnapshotMissing = state.backgroundCount > 0;
    if (state.terminalFailure && state.terminalFailure.at < busyAt) state.terminalFailure = undefined;
    if (state.lastToolFailed && state.lastToolFailed.at < busyAt) state.lastToolFailed = undefined;
  }
  observe(event: HostEvent) {
    if (!("sessionID" in event.data) || !telemetryEvents.some((type) => type === event.type)) return;
    const state = this.ensure(event.data.sessionID);
    switch (event.type) {
      case "session.execution.started":
        state.terminalFailure = state.lastToolFailed = state.retry = undefined;
        state.idle = false;
        break;
      case "session.step.started":
        state.stepsObserved++;
        state.idle = false;
        state.terminalFailure = state.lastToolFailed = state.retry = undefined;
        break;
      case "session.reasoning.started":
        state.lastToolFailed = undefined;
        state.idle = false;
        break;
      case "session.reasoning.ended":
      case "session.step.ended":
        break;
      case "session.tool.input.started":
        state.tools.set(event.data.id, event.data.name);
        state.lastToolFailed = undefined;
        break;
      case "session.tool.called": {
        const name = state.tools.get(event.data.id);
        state.idle = false;
        state.lastToolFailed = undefined;
        if (!name) state.partial = true;
        const { command, filePath, path } = event.data.input;
        const label =
          typeof command === "string"
            ? /^\s*([\w./-]+)(?:\s+(build|test|lint|typecheck|install|run)\b)?/.exec(command)?.[0]
            : (filePath ?? path);
        state.tools.set(
          event.data.id,
          `${name ?? "tool"}${typeof label === "string" ? `: ${label.slice(0, 80)}` : ""}`,
        );
        break;
      }
      case "session.tool.progress":
        if (!state.tools.has(event.data.id)) state.partial = true;
        break;
      case "session.tool.success":
        state.tools.delete(event.data.id);
        state.lastToolFailed = undefined;
        break;
      case "session.tool.failed":
        state.tools.delete(event.data.id);
        state.lastToolFailed = failure(event);
        break;
      case "session.step.failed":
        state.lastToolFailed = failure(event);
        break;
      case "session.shell.started":
        state.shells.add(event.data.shell.id);
        break;
      case "session.shell.ended":
        state.shells.delete(event.data.shell.id);
        break;
      case "session.retry.scheduled": {
        const { kind, message } = failure(event);
        state.retry = { attempt: event.data.attempt, nextAt: event.data.at, message, kind };
        state.lastToolFailed = undefined;
        break;
      }
      case "session.usage.updated": {
        if (event.created < state.usageAt) return;
        state.usageAt = event.created;
        const { tokens, cost } = event.data;
        state.usage = {
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cacheRead: tokens.cache.read,
          cacheWrite: tokens.cache.write,
          costUsd: cost,
        };
        return;
      }
      case "session.status":
        state.idle = event.data.status.type === "idle";
        state.retry =
          event.data.status.type === "retry"
            ? {
                attempt: event.data.status.attempt,
                nextAt: event.data.status.next,
                message: event.data.status.message.slice(0, 240),
              }
            : undefined;
        break;
      case "session.execution.failed":
      case "session.execution.succeeded":
      case "session.execution.interrupted":
      case "session.idle":
        if (event.type === "session.execution.failed") state.terminalFailure = failure(event);
        if (event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted")
          state.terminalFailure = undefined;
        if (event.type === "session.execution.interrupted") state.lastToolFailed = undefined;
        state.tools.clear();
        state.retry = undefined;
        state.idle = true;
        break;
      default:
        return;
    }
    state.activityUpdatedAt = event.created;
    if (!state.idle) state.lastProgressAt = event.created;
  }
}
