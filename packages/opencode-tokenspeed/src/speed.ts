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
// Every value is tracked per session id, so concurrent sessions, such as a main
// conversation and its subagents, never share or inherit each other's rate.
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

interface StepState {
  startedAt: number | null;
  receivedAt: number | null;
  ttft: number | null;
  totalChars: number;
  samples: [number, number][];
  lastDeltaAt: number;
  speed: number;
}

interface TurnState {
  startedAt: number;
  tokens: number;
}

function freshStep(): StepState {
  return { startedAt: null, receivedAt: null, ttft: null, totalChars: 0, samples: [], lastDeltaAt: 0, speed: 0 };
}

function updateRate(step: StepState, now: number): void {
  // A gap longer than the window means the old samples describe a past burst;
  // restart the window on the current delta instead of diluting the rate.
  const first = step.samples[0];
  if (step.samples.length > 1 && first && now - first[0] > WINDOW_MS) step.samples.length = 0;
  step.samples.push([now, step.totalChars]);
  while (step.samples.length > 2) {
    const oldest = step.samples[0];
    if (!oldest || now - oldest[0] <= WINDOW_MS) break;
    step.samples.shift();
  }

  const head = step.samples[0];
  if (!head) return;
  const [t0, c0] = head;
  const span = now - t0;
  if (span < MIN_SPAN_MS) return;
  const instantaneous = (((step.totalChars - c0) / span) * 1000) / CHARS_PER_TOKEN;
  step.speed = step.speed ? step.speed * 0.6 + instantaneous * 0.4 : instantaneous;
}

export class SpeedTracker {
  private steps = new Map<string, StepState>();
  private turns = new Map<string, TurnState>();
  private stepRates = new Map<string, number>();
  private averages = new Map<string, number>();
  private busy = new Set<string>();

  /**
   * Feeds one server event. Returns the session whose snapshot may have
   * changed, or null for events the tracker ignores.
   */
  onEvent(event: { type: string; created?: number; data?: unknown }): string | null {
    const data = event.data as
      { sessionID?: string; delta?: string; started?: number; eventCreated?: number; tokens?: TokenCounts } | undefined;
    if (!data?.sessionID) return null;
    const clientNow = Date.now();
    const serverNow = event.created ?? data.eventCreated;
    const now = serverNow ?? clientNow;
    const sessionID = data.sessionID;

    switch (event.type) {
      // An execution is one turn of the agent loop, so these bracket exactly
      // the span the indicator stays visible for. The host derives its own
      // running state from the same events.
      case "session.execution.started": {
        this.busy.add(sessionID);
        this.turns.set(sessionID, { startedAt: now, tokens: 0 });
        return sessionID;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        const turn = this.turns.get(sessionID);
        if (turn) {
          // Exact output for the whole turn, including tool-call steps and the
          // time spent waiting on them.
          const elapsed = now - turn.startedAt;
          if (turn.tokens > 0 && elapsed > 0) this.averages.set(sessionID, (turn.tokens / elapsed) * 1000);
          this.turns.delete(sessionID);
        }
        this.busy.delete(sessionID);
        // The turn is over: drop the last step so its rate or TTFT cannot
        // reappear as stale data before the next turn's first delta.
        this.steps.set(sessionID, freshStep());
        return sessionID;
      }
      case "session.step.started": {
        // Step events also mark the session busy, so a turn already running
        // when the plugin loads still shows.
        this.busy.add(sessionID);
        const step = freshStep();
        // `started` is the actual request start; `created` is the event's
        // delivery time, which can trail the first token by seconds.
        step.startedAt = data.started ?? now;
        // Record client receipt time separately so GUI `step.ended`/`step.failed`
        // (which lack a server timestamp) never mix client and server clocks.
        step.receivedAt = clientNow;
        this.steps.set(sessionID, step);
        return sessionID;
      }
      case "session.step.first-token": {
        const step = this.steps.get(sessionID);
        if (step?.startedAt != null && step.ttft === null) {
          const ttft = now - step.startedAt;
          if (ttft > 0) step.ttft = ttft;
        }
        return sessionID;
      }
      case "session.step.ended":
      case "session.step.failed": {
        // Keep the last step's ttft visible, but the stream is over.
        const step = this.steps.get(sessionID) ?? freshStep();
        if (data.tokens) {
          this.accrue(sessionID, data.tokens);
          // A step with output but no streamed delta is common, e.g. a step
          // that only writes tool arguments. Record its exact rate here so the
          // session keeps showing its own number during tool execution, before
          // any turn average exists.
          this.recordStepRate(sessionID, step, serverNow, clientNow, data.tokens);
        }
        this.steps.set(sessionID, { ...freshStep(), ttft: step.ttft });
        return sessionID;
      }
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.tool.input.delta": {
        const delta = data.delta;
        if (!delta) return null;
        this.busy.add(sessionID);
        const step = this.steps.get(sessionID) ?? freshStep();
        this.steps.set(sessionID, step);
        // First observed delta doubles as the first token when the
        // session.step.first-token event is unavailable.
        if (step.ttft === null && step.startedAt !== null) {
          const ttft = now - step.startedAt;
          if (ttft > 0) step.ttft = ttft;
        }
        step.totalChars += delta.length;
        step.lastDeltaAt = now;
        updateRate(step, now);
        return sessionID;
      }
      default:
        return null;
    }
  }

  /** Expires quiet streams to idle; returns the affected session ids. */
  tick(now: number): string[] {
    const changed: string[] = [];
    for (const [sessionID, step] of this.steps) {
      if (step.speed && now - step.lastDeltaAt > IDLE_MS) {
        step.speed = 0;
        step.samples.length = 0;
        changed.push(sessionID);
      }
    }
    return changed;
  }

  private accrue(sessionID: string, tokens: TokenCounts): void {
    const turn = this.turns.get(sessionID);
    // Reasoning is output the user paid for and the live estimate counts its
    // deltas, so the turn average includes it.
    if (turn) turn.tokens += tokens.output + tokens.reasoning;
  }

  private recordStepRate(
    sessionID: string,
    step: StepState,
    serverNow: number | undefined,
    clientNow: number,
    tokens: TokenCounts,
  ): void {
    const elapsed =
      serverNow !== undefined
        ? step.startedAt !== null
          ? serverNow - step.startedAt
          : 0
        : step.receivedAt !== null
          ? clientNow - step.receivedAt
          : 0;
    const produced = tokens.output + tokens.reasoning;
    if (produced > 0 && elapsed > 0) this.stepRates.set(sessionID, (produced / elapsed) * 1000);
  }

  snapshot(sessionID: string): SpeedSnapshot {
    const step = this.steps.get(sessionID);
    const busy = this.busy.has(sessionID);
    const stepRate = this.stepRates.get(sessionID) ?? 0;
    const average = this.averages.get(sessionID) ?? 0;
    if (!step) return { speed: 0, step: stepRate, average, ttft: null, busy };
    return { speed: step.speed, step: stepRate, average, ttft: step.ttft, busy };
  }
}
