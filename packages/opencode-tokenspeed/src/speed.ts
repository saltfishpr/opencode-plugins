// Token speed estimation shared by the TUI and GUI parts.
//
// Providers do not report token counts while streaming, so the live rate is
// estimated from streamed characters over a short sliding window at roughly
// 4 characters per token. The estimate is smoothed with an EMA and expires to
// 0 once the stream goes quiet.
//
// Each completed step records its exact token count over the step's wall time,
// and each completed turn records the same over the whole turn. The UI shows
// the step rate before the turn average while no characters stream, so a
// session that has not finished a turn yet still shows a real number instead of
// an empty placeholder.
//
// Every value is tracked per server and session id, so concurrent sessions,
// such as a main conversation and its subagents, never share or inherit each
// other's rate. The monitor owns the state, its idle timer, and change
// notifications; the UI parts only render snapshots.
//
// Everything here is framework-free so both UI processes can use it unchanged.

const CHARS_PER_TOKEN = 4;
/** Sliding window for the instantaneous rate, in ms. */
const WINDOW_MS = 2000;
/** Without new deltas for this long, the stream counts as idle. */
const IDLE_MS = 1500;
/** Minimum window span before a rate is computed, in ms. */
const MIN_SPAN_MS = 300;

export interface SpeedSnapshot {
  /** Estimated output tokens per second; 0 when not streaming. */
  readonly speed: number;
  /** Exact tokens per second of the last completed step; 0 before the first one. */
  readonly step: number;
  /** Exact tokens per second of the last completed turn; 0 before the first one. */
  readonly average: number;
  /** Time from step start to the first streamed token, in ms. */
  readonly ttft: number | null;
  /** The agent is working on this session, including steps without output. */
  readonly busy: boolean;
}

export interface SpeedEvent {
  readonly type: string;
  readonly created?: number;
  readonly data?: unknown;
}

export type CancelFn = () => void;
export type ScheduleFn = (delayMs: number, run: () => void) => CancelFn;

export interface SpeedMonitorOptions {
  readonly schedule: ScheduleFn;
  readonly now?: () => number;
  readonly onChange?: (serverId: string, sessionID: string, snapshot: SpeedSnapshot) => void;
}

/**
 * The rate to show for a snapshot: the live estimate while deltas stream, else
 * the session's last completed step, else its last completed turn.
 */
export function displayRate(snapshot: SpeedSnapshot): number {
  if (snapshot.speed > 0) return snapshot.speed;
  if (snapshot.step > 0) return snapshot.step;
  return snapshot.average;
}

interface TokenCounts {
  readonly output: number;
  readonly reasoning: number;
}

interface ClockStamp {
  /** Server event time, when the event carries one. */
  readonly server: number | null;
  /** Client receipt time. */
  readonly client: number;
}

interface TurnState {
  readonly started: ClockStamp;
  tokens: number;
}

interface StepState {
  readonly started: ClockStamp | null;
  totalChars: number;
  samples: [number, number][];
  sampleClock: "server" | "client" | null;
  lastDeltaClientAt: number;
  speed: number;
}

interface SessionState {
  busy: boolean;
  turn: TurnState | null;
  step: StepState | null;
  ttft: number | null;
  stepRate: number;
  average: number;
}

const EMPTY_SNAPSHOT: SpeedSnapshot = Object.freeze({
  speed: 0,
  step: 0,
  average: 0,
  ttft: null,
  busy: false,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readTokens(value: unknown): TokenCounts | null {
  if (!isRecord(value)) return null;
  const output = finiteNumber(value.output);
  const reasoning = finiteNumber(value.reasoning);
  if (output === null && reasoning === null) return null;
  return { output: output ?? 0, reasoning: reasoning ?? 0 };
}

function freshStep(started: ClockStamp | null): StepState {
  return { started, totalChars: 0, samples: [], sampleClock: null, lastDeltaClientAt: 0, speed: 0 };
}

function elapsedMs(start: ClockStamp, end: ClockStamp): number {
  if (start.server !== null && end.server !== null) return end.server - start.server;
  return end.client - start.client;
}

function snapshotOf(state: SessionState): SpeedSnapshot {
  return {
    speed: state.step?.speed ?? 0,
    step: state.stepRate,
    average: state.average,
    ttft: state.ttft,
    busy: state.busy,
  };
}

function snapshotsEqual(a: SpeedSnapshot, b: SpeedSnapshot): boolean {
  return a.speed === b.speed && a.step === b.step && a.average === b.average && a.ttft === b.ttft && a.busy === b.busy;
}

function updateRate(step: StepState, clock: ClockStamp): void {
  const domain = clock.server !== null ? "server" : "client";
  const sampleAt = clock.server !== null ? clock.server : clock.client;
  if (step.sampleClock !== domain) {
    step.samples.length = 0;
    step.sampleClock = domain;
  }
  // A gap longer than the idle limit or a backwards clock means the old
  // samples describe a past burst; restart the window on the current delta.
  const last = step.samples[step.samples.length - 1];
  if (last && (sampleAt < last[0] || sampleAt - last[0] > IDLE_MS)) step.samples.length = 0;
  while (step.samples.length > 0) {
    const oldest = step.samples[0];
    if (!oldest || sampleAt - oldest[0] <= WINDOW_MS) break;
    step.samples.shift();
  }
  step.samples.push([sampleAt, step.totalChars]);

  const head = step.samples[0];
  if (!head) return;
  const span = sampleAt - head[0];
  if (span < MIN_SPAN_MS) return;
  const instantaneous = (((step.totalChars - head[1]) / span) * 1000) / CHARS_PER_TOKEN;
  step.speed = step.speed ? step.speed * 0.6 + instantaneous * 0.4 : instantaneous;
}

export class SpeedMonitor {
  private readonly schedule: ScheduleFn;
  private readonly now: () => number;
  private readonly onChange: SpeedMonitorOptions["onChange"] | null;
  private readonly servers = new Map<string, Map<string, SessionState>>();
  private timer: CancelFn | null = null;
  private disposed = false;

  constructor(options: SpeedMonitorOptions) {
    this.schedule = options.schedule;
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange ?? null;
  }

  /**
   * Feeds one server event. Returns whether the event was accepted for a known
   * or newly created session; ignored events leave no state behind.
   */
  ingest(event: SpeedEvent, serverId = "local"): boolean {
    if (this.disposed) return false;
    if (!event || typeof event.type !== "string") return false;
    if (!isRecord(event.data)) return false;
    const payload = event.data;
    const rawSessionID = payload.sessionID;
    if (typeof rawSessionID !== "string" || rawSessionID.length === 0) return false;
    const sessionID = rawSessionID;

    const clock: ClockStamp = {
      server: finiteNumber(event.created) ?? finiteNumber(payload.eventCreated),
      client: this.now(),
    };
    let state = this.findSession(serverId, sessionID);
    const before = state ? snapshotOf(state) : EMPTY_SNAPSHOT;

    switch (event.type) {
      // An execution is one turn of the agent loop, so these bracket exactly
      // the span the indicator stays visible for. The host derives its own
      // running state from the same events.
      case "session.execution.started": {
        state = this.ensureSession(serverId, sessionID);
        state.busy = true;
        state.turn = { started: clock, tokens: 0 };
        state.step = null;
        state.ttft = null;
        break;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        if (!state) return false;
        if (state.turn) {
          // Exact output for the whole turn, including tool-call steps and the
          // time spent waiting on them.
          const elapsed = elapsedMs(state.turn.started, clock);
          if (state.turn.tokens > 0 && elapsed > 0) state.average = (state.turn.tokens / elapsed) * 1000;
          state.turn = null;
        }
        state.busy = false;
        state.step = null;
        state.ttft = null;
        break;
      }
      case "session.step.started": {
        // Step events also mark the session busy, so a turn already running
        // when the plugin loads still shows.
        state = this.ensureSession(serverId, sessionID);
        state.busy = true;
        // `started` is the actual request start; `created` is the event's
        // delivery time, which can trail the first token by seconds.
        state.step = freshStep({ server: finiteNumber(payload.started) ?? clock.server, client: clock.client });
        state.ttft = null;
        break;
      }
      case "session.step.first-token": {
        if (!state) return false;
        if (state.ttft === null && state.step?.started) {
          const ttft = elapsedMs(state.step.started, clock);
          if (ttft > 0) state.ttft = ttft;
        }
        break;
      }
      case "session.step.ended":
      case "session.step.failed": {
        if (!state) return false;
        const tokens = readTokens(payload.tokens);
        const step = state.step;
        if (tokens) {
          if (state.turn) state.turn.tokens += tokens.output + tokens.reasoning;
          // A step with output but no streamed delta is common, e.g. a step
          // that only writes tool arguments. Record its exact rate here so the
          // session keeps showing its own number during tool execution, before
          // any turn average exists.
          const produced = tokens.output + tokens.reasoning;
          if (produced > 0 && step?.started) {
            const elapsed = elapsedMs(step.started, clock);
            if (elapsed > 0) state.stepRate = (produced / elapsed) * 1000;
          }
        }
        // Keep the last step's ttft visible, but the stream is over.
        state.step = null;
        break;
      }
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.tool.input.delta": {
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        if (delta.length === 0) return false;
        state = this.ensureSession(serverId, sessionID);
        state.busy = true;
        if (!state.step) state.step = freshStep(null);
        const step = state.step;
        // First observed delta doubles as the first token when the
        // session.step.first-token event is unavailable.
        if (state.ttft === null && step.started) {
          const ttft = elapsedMs(step.started, clock);
          if (ttft > 0) state.ttft = ttft;
        }
        step.totalChars += delta.length;
        step.lastDeltaClientAt = clock.client;
        updateRate(step, clock);
        break;
      }
      default:
        return false;
    }

    if (!state) return false;
    this.syncTick();
    const after = snapshotOf(state);
    if (!snapshotsEqual(before, after)) this.emit(serverId, sessionID, after);
    return true;
  }

  snapshot(sessionID: string, serverId = "local"): SpeedSnapshot {
    const state = this.findSession(serverId, sessionID);
    return state ? snapshotOf(state) : EMPTY_SNAPSHOT;
  }

  activeSnapshot(sessionID: string, serverId = "local"): SpeedSnapshot | undefined {
    const state = this.findSession(serverId, sessionID);
    if (!state?.busy) return undefined;
    return snapshotOf(state);
  }

  clearServer(serverId: string): void {
    if (this.disposed) return;
    const sessions = this.servers.get(serverId);
    if (!sessions) return;
    const busy: string[] = [];
    for (const [sessionID, state] of sessions) {
      if (state.busy) busy.push(sessionID);
    }
    this.servers.delete(serverId);
    this.syncTick();
    for (const sessionID of busy) this.emit(serverId, sessionID, EMPTY_SNAPSHOT);
  }

  pruneServers(keep: Iterable<string>): void {
    if (this.disposed) return;
    const kept = new Set(keep);
    for (const serverId of [...this.servers.keys()]) {
      if (!kept.has(serverId)) this.clearServer(serverId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.clearTimer();
    this.servers.clear();
    this.disposed = true;
  }

  private findSession(serverId: string, sessionID: string): SessionState | undefined {
    return this.servers.get(serverId)?.get(sessionID);
  }

  private ensureSession(serverId: string, sessionID: string): SessionState {
    let sessions = this.servers.get(serverId);
    if (!sessions) {
      sessions = new Map();
      this.servers.set(serverId, sessions);
    }
    let state = sessions.get(sessionID);
    if (!state) {
      state = { busy: false, turn: null, step: null, ttft: null, stepRate: 0, average: 0 };
      sessions.set(sessionID, state);
    }
    return state;
  }

  private syncTick(): void {
    if (this.disposed) return;
    // Wake exactly when the earliest live stream reaches its idle deadline.
    let due = Infinity;
    for (const sessions of this.servers.values()) {
      for (const state of sessions.values()) {
        const step = state.step;
        if (step && step.speed > 0) {
          const expiry = step.lastDeltaClientAt + IDLE_MS + 1;
          if (expiry < due) due = expiry;
        }
      }
    }
    if (due === Infinity) {
      this.clearTimer();
      return;
    }
    if (this.timer !== null) return;
    const delayMs = Math.max(0, due - this.now());
    let cancelHandle: CancelFn = () => {};
    const timer: CancelFn = () => cancelHandle();
    this.timer = timer;
    cancelHandle = this.schedule(delayMs, () => {
      if (this.timer !== timer) return;
      this.timer = null;
      this.runTick();
    });
  }

  private runTick(): void {
    if (this.disposed) return;
    const now = this.now();
    const changed: Array<[string, string, SpeedSnapshot]> = [];
    for (const [serverId, sessions] of this.servers) {
      for (const [sessionID, state] of sessions) {
        const step = state.step;
        if (!step || now - step.lastDeltaClientAt <= IDLE_MS) continue;
        step.samples = [];
        step.sampleClock = null;
        if (step.speed > 0) {
          step.speed = 0;
          changed.push([serverId, sessionID, snapshotOf(state)]);
        }
      }
    }
    this.syncTick();
    for (const [serverId, sessionID, snapshot] of changed) {
      this.emit(serverId, sessionID, snapshot);
    }
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    const timer = this.timer;
    this.timer = null;
    timer();
  }

  private emit(serverId: string, sessionID: string, snapshot: SpeedSnapshot): void {
    if (this.disposed || !this.onChange) return;
    this.onChange(serverId, sessionID, snapshot);
  }
}
