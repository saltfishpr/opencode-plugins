import type {
  PermissionOption,
  RequestPermissionOutcome,
  RequestPermissionRequest,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import { deferred, delay, untilAbort } from "../async.js";
import { logInfo, logWarn } from "../log.js";

type Decision = "allow" | "always" | "reject";

/** Replies the native approval card can produce. */
type Reply = "once" | "always" | "reject";

/** How long to wait for the reply event after the assert settles. */
const REPLY_EVENT_TIMEOUT_MS = 3_000;

/** The OpenCode turn an ACP reverse request belongs to. */
export interface TurnContext {
  readonly sessionID: string;
  readonly agentName: string;
  /** Absolute working directory the ACP session was created with. */
  readonly cwd: string;
  /** Aborts when the turn is cancelled or ends. */
  readonly signal: AbortSignal;
  /** Label shown on approval cards and forms when this turn belongs to a background ACP Task. */
  readonly taskLabel?: string;
  /** Notifies the owner when a user-facing permission card or form becomes pending or settles. */
  readonly onInteractionChange?: (delta: 1 | -1) => void;
}

interface Waiter {
  readonly nonce: string;
  readonly sessionID: string;
  requestID: string | undefined;
  cancelled: boolean;
  readonly asked: Promise<string>;
  readonly replied: Promise<Reply>;
  readonly resolveAsked: (requestID: string) => void;
  readonly resolveReplied: (reply: Reply) => void;
}

interface Target {
  /** OpenCode permission action, namespaced so it cannot collide with built-in tools. */
  readonly action: string;
  /** Concrete values the agent is asking about. */
  readonly resources: string[];
  /** Patterns saved when the user chooses "always"; omitted when a resource is not literal. */
  readonly save: string[];
}

/**
 * Turns ACP `session/request_permission` into OpenCode's native approval card.
 *
 * The ACP agent only knows its own session ID, so the client attaches the
 * OpenCode session and working directory to each running turn. A request first
 * adds a session-local `ask` rule for its action, because an unmatched action
 * inherits OpenCode's allow-all default. When the user chooses "always" the
 * server saves the `save` patterns; later identical requests resolve through
 * that saved rule without showing the card again.
 *
 * A `metadata.acpRequest` nonce correlates the assert with the
 * `permission.asked` / `permission.replied` events. Without it the promise
 * could tell whether the request was allowed, but not whether the user chose
 * "once" or "always", and ACP has no other way to distinguish the two.
 */
export class PermissionBroker {
  private readonly waiters = new Map<string, Waiter>();
  private readonly stop = new AbortController();
  private readonly hook: Promise<{ dispose(): Promise<void> } | undefined>;

  constructor(private readonly ctx: Plugin.Context) {
    // `assert` has no message field, so the agent's explanation reaches the
    // card through the evaluate hook.
    this.hook = ctx.permission
      .hook("evaluate", (event) => {
        const message = event.metadata?.["acpMessage"];
        if (typeof message === "string" && message.length > 0) event.message = message;
      })
      .catch((error: unknown) => {
        logWarn("acp", `could not register the permission message hook: ${messageOf(error)}`);
        return undefined;
      });

    void this.watch();
  }

  /** Answers one ACP permission request and returns the outcome the agent should apply. */
  async request(params: RequestPermissionRequest, turn: TurnContext): Promise<RequestPermissionOutcome> {
    const target = targetOf(params.toolCall, turn.cwd);
    logInfo("acp", `approval requested for ${target.action}: ${target.resources.join(", ")}`);

    try {
      await this.ensureAsk(turn.sessionID, target.action);
    } catch (error) {
      logWarn("acp", `could not add an ask rule for ${target.action}: ${messageOf(error)}`);
      return cancelled();
    }

    const nonce = crypto.randomUUID();
    const asked = deferred<string>();
    const replied = deferred<Reply>();
    const waiter: Waiter = {
      nonce,
      sessionID: turn.sessionID,
      requestID: undefined,
      cancelled: false,
      asked: asked.promise,
      replied: replied.promise,
      resolveAsked: asked.resolve,
      resolveReplied: replied.resolve,
    };

    this.waiters.set(nonce, waiter);

    const rawExplanation = approvalMessage(params);
    const taskPrefix = turn.taskLabel ? `[ACP Task: ${turn.taskLabel}]` : "";
    const explanation = [taskPrefix, rawExplanation].filter((part) => part.length > 0).join("\n");
    const input = {
      sessionID: turn.sessionID,
      action: target.action,
      resources: target.resources,
      // `save` may be omitted but not `undefined`: the assertion schema accepts
      // a missing key, and rejects an undefined value.
      ...(target.save.length > 0 ? { save: target.save } : {}),
      metadata: {
        acpRequest: nonce,
        // An empty string would render as a blank block on the approval card.
        ...(explanation.length > 0 ? { acpMessage: explanation } : {}),
      },
    };

    const settled = Promise.resolve()
      .then(() => this.ctx.permission.assert(input))
      .then(
        () => ({ allowed: true as const }),
        (error: unknown) => ({ allowed: false as const, error }),
      );

    const abort = untilAbort(turn.signal);
    let notifiedPending = false;

    try {
      const first = await Promise.race([
        waiter.asked.then((requestID) => ({ kind: "asked" as const, requestID })),
        settled.then((result) => ({ kind: "settled" as const, result })),
        abort.promise.then(() => ({ kind: "aborted" as const })),
      ]);

      if (first.kind === "aborted") {
        logInfo("acp", "approval cancelled because the turn ended before a decision");
        this.cancelWaiter(waiter);
        return cancelled();
      }

      if (first.kind === "settled") {
        const detail = first.result.allowed ? "" : `: ${messageOf(first.result.error)}`;
        logInfo(
          "acp",
          `approval ${first.result.allowed ? "allowed" : "rejected"} without waiting for a card reply${detail}`,
        );
        return first.result.allowed ? option(params, "allow") : option(params, "reject");
      }

      notifiedPending = true;
      turn.onInteractionChange?.(1);

      // The card is on screen. The reply event is published just before the
      // assert settles, but it can reach this plugin a moment later.
      const reply = await Promise.race([
        waiter.replied,
        abort.promise.then(() => "cancelled" as const),
        delay(REPLY_EVENT_TIMEOUT_MS).then(() => "timeout" as const),
      ]);

      if (reply === "cancelled") {
        this.cancelWaiter(waiter);
        return cancelled();
      }

      // The reply may have timed out, but the user can still interrupt while
      // the card is open. Never wait for the assert without watching the turn.
      const result = await Promise.race([settled, abort.promise.then(() => "cancelled" as const)]);

      if (result === "cancelled") {
        this.cancelWaiter(waiter);
        return cancelled();
      }

      if (!result.allowed) return option(params, "reject");
      if (reply === "always") return option(params, "always");
      return option(params, "allow");
    } finally {
      if (notifiedPending) turn.onInteractionChange?.(-1);
      abort.dispose();
      if (!waiter.cancelled || waiter.requestID !== undefined) this.waiters.delete(nonce);
    }
  }

  cancelSession(sessionID: string): void {
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.sessionID === sessionID) this.cancelWaiter(waiter);
    }
  }

  /** Stops listening for permission events and rejects every pending card. */
  close(): void {
    this.stop.abort();
    for (const waiter of [...this.waiters.values()]) this.cancelWaiter(waiter);
    void this.hook
      .then((registration) => registration?.dispose())
      .catch((error: unknown) => {
        logWarn("acp", `could not dispose the permission message hook: ${messageOf(error)}`);
      });
  }

  /**
   * Adds one `ask` rule per action to the session. The rule is broad because
   * the action namespace belongs to remote ACP tools; resources stay concrete
   * so "always" only saves the values the user actually approved.
   *
   * Reads the rules on every request: another client can replace them, and a
   * cached "already added" record would then let an approval pass unnoticed.
   */
  private async ensureAsk(sessionID: string, action: string): Promise<void> {
    const session = await this.ctx.session.get({ sessionID });
    const rules = session.permissions ?? [];
    const exists = rules.some((rule) => rule.action === action && rule.resource === "*" && rule.effect === "ask");
    if (exists) return;

    await this.ctx.session.update({
      sessionID,
      permissions: [...rules, { action, resource: "*", effect: "ask" }],
    });
  }

  private async watch(): Promise<void> {
    try {
      const events = this.ctx.event.subscribe({
        types: ["permission.asked", "permission.replied"],
        signal: this.stop.signal,
      });

      for await (const event of events) {
        if (event.type === "permission.asked") {
          const nonce = event.data.metadata?.["acpRequest"];
          if (typeof nonce !== "string") continue;

          const waiter = this.waiters.get(nonce);
          if (waiter === undefined) continue;

          waiter.requestID = event.data.id;
          if (waiter.cancelled) {
            void this.reject(waiter);
            this.waiters.delete(nonce);
          } else {
            waiter.resolveAsked(event.data.id);
          }
          continue;
        }

        if (event.type === "permission.replied") {
          logInfo("acp", `approval reply: ${event.data.reply}`);
          for (const [nonce, waiter] of this.waiters) {
            if (waiter.requestID !== event.data.requestID) continue;
            waiter.resolveReplied(event.data.reply);
            this.waiters.delete(nonce);
            break;
          }
        }
      }
    } catch (error) {
      if (!this.stop.signal.aborted) {
        console.warn(`[acp] permission event stream stopped: ${messageOf(error)}`);
      }
    }
  }

  private cancelWaiter(waiter: Waiter): void {
    waiter.cancelled = true;

    if (waiter.requestID !== undefined) {
      void this.reject(waiter);
      return;
    }

    // The assert may not have created the card yet. Keep the waiter until the
    // ask arrives so the request does not stay pending after the turn ends.
    void waiter.asked.then(() => this.reject(waiter));
    // The event stream can be down or the ask event can be missed; look the
    // request up directly so an interrupt still clears the native card.
    void this.rejectByLookup(waiter);
    setTimeout(() => this.waiters.delete(waiter.nonce), 5_000).unref();
  }

  private async rejectByLookup(waiter: Waiter): Promise<void> {
    for (const wait of [0, 250, 1_000]) {
      if (wait > 0) await delay(wait);
      if (waiter.requestID !== undefined) return;

      try {
        const requests = await this.ctx.permission.list({ sessionID: waiter.sessionID });
        const request = requests.find((item) => item.metadata?.["acpRequest"] === waiter.nonce);
        if (request === undefined) continue;

        waiter.requestID = request.id;
        await this.reject(waiter);
        return;
      } catch {
        return;
      }
    }
  }

  private async reject(waiter: Waiter): Promise<void> {
    if (waiter.requestID === undefined) return;

    try {
      await this.ctx.permission.reply({
        sessionID: waiter.sessionID,
        requestID: waiter.requestID,
        decision: "reject",
      });
    } catch {
      // The request was already answered or the session went away.
    }
  }
}

/**
 * Returns the agent's own explanation of the operation, or "" when it sent none.
 *
 * Only the free-form text is forwarded: the card already shows the action and
 * resources, and its three buttons express OpenCode's decisions rather than the
 * agent's ACP options.
 */
function approvalMessage(params: RequestPermissionRequest): string {
  return (params.toolCall.content ?? [])
    .flatMap((item) => (item.type === "content" && item.content.type === "text" ? [item.content.text.trim()] : []))
    .filter((text) => text.length > 0)
    .join("\n");
}

/** Maps one ACP tool call to the action and resources shown in the native card. */
export function targetOf(tool: ToolCall | ToolCallUpdate, cwd: string): Target {
  const kind = tool.kind ?? "other";
  const raw = asRecord(tool.rawInput);
  const paths = [...(tool.locations ?? []).map((item) => item.path), ...diffs(tool.content).map((item) => item.path)];
  const path = relative(
    cwd,
    paths[0] ?? pickString(raw, ["path", "file", "filepath", "filename"]) ?? tool.title ?? tool.toolCallId,
  );
  const name = toolName(kind, tool.name);

  if (kind === "execute") {
    const command = pickString(raw, ["commandline", "command", "cmd"]) ?? tool.title ?? tool.toolCallId;
    return { action: "acp.bash", resources: [command], save: saveOf([command]) };
  }

  if (kind === "edit") {
    const files = [...new Set(paths.map((item) => relative(cwd, item)))];
    const resources = files.length > 0 ? files : [path];
    return { action: `acp.${name}`, resources, save: saveOf(resources) };
  }

  if (kind === "read") {
    return { action: `acp.${name}`, resources: [path], save: saveOf([path]) };
  }

  if (kind === "search") {
    const pattern = pickString(raw, ["query", "pattern", "regex", "glob", "search"]) ?? tool.title ?? tool.toolCallId;
    return { action: `acp.${name}`, resources: [pattern], save: saveOf([pattern]) };
  }

  if (kind === "fetch") {
    const url = pickString(raw, ["url", "uri"]) ?? tool.title ?? tool.toolCallId;
    return { action: "acp.webfetch", resources: [url], save: saveOf([url]) };
  }

  const resource = tool.title ?? pickString(raw, ["path", "command", "url"]) ?? tool.toolCallId;
  return { action: `acp.${name}`, resources: [resource], save: saveOf([resource]) };
}

/** Chooses the ACP option that matches the user's decision. */
export function option(params: RequestPermissionRequest, decision: Decision): RequestPermissionOutcome {
  if (decision === "reject") {
    const reject =
      find(params.options, "reject_once") ??
      find(params.options, "reject_always") ??
      byName(params.options, /reject|deny|decline|no/i);
    return reject === undefined ? cancelled() : selected(reject);
  }

  if (decision === "always") {
    const always =
      find(params.options, "allow_always") ??
      find(params.options, "allow_once") ??
      byName(params.options, /allow|approve|accept|yes/i);
    return always === undefined ? cancelled() : selected(always);
  }

  const once =
    find(params.options, "allow_once") ??
    find(params.options, "allow_always") ??
    byName(params.options, /allow|approve|accept|yes/i);
  return once === undefined ? cancelled() : selected(once);
}

function find(options: readonly PermissionOption[], kind: string): PermissionOption | undefined {
  return options.find((item) => (item.kind as string) === kind);
}

function byName(options: readonly PermissionOption[], pattern: RegExp): PermissionOption | undefined {
  return options.find((item) => pattern.test(`${item.kind} ${item.name}`));
}

function selected(option: PermissionOption): RequestPermissionOutcome {
  return { outcome: "selected", optionId: option.optionId };
}

function cancelled(): RequestPermissionOutcome {
  return { outcome: "cancelled" };
}

/** Literal values only: a resource containing a wildcard would widen the saved rule. */
function saveOf(resources: string[]): string[] {
  return resources.filter((item) => item.length > 0 && !/[*?]/.test(item));
}

function toolName(kind: string, name: string | null | undefined): string {
  if (kind === "execute") return "bash";
  if (kind === "edit") return "edit";
  if (kind === "read") return /list|dir|tree/i.test(name ?? "") ? "list" : "read";
  if (kind === "search") return /glob|files/i.test(name ?? "") ? "glob" : "grep";
  if (kind === "fetch") return "webfetch";
  return slug(name ?? kind) || "other";
}

function diffs(content: ToolCallContent[] | null | undefined): Array<{ path: string }> {
  return (content ?? []).flatMap((item) => (item.type === "diff" ? [{ path: item.path }] : []));
}

function relative(cwd: string, path: string): string {
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(raw: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (raw === undefined) return undefined;

  for (const [key, value] of Object.entries(raw)) {
    if (!keys.includes(key.toLowerCase())) continue;
    if (typeof value === "string" && value.length > 0) return value;
  }

  return undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
