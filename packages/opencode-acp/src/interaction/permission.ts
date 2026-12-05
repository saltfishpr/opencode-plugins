import type {
  PermissionOption,
  RequestPermissionOutcome,
  RequestPermissionRequest,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { OpenCodeEvent } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { deferred, delay, untilAbort } from "../async.js";
import { logInfo, logWarn } from "../log.js";
import type { TurnContext } from "./reverse-requests.js";

type Decision = "allow" | "always" | "reject";

type Reply = Extract<OpenCodeEvent, { type: "permission.replied" }>["data"]["reply"];

const REPLY_EVENT_TIMEOUT_MS = 3_000;
const LOOKUP_WINDOW_MS = 5_000;
const CLOSE_TIMEOUT_MS = 500;

interface Waiter {
  readonly nonce: string;
  readonly sessionID: string;
  requestID?: string;
  reply?: Reply;
  asserted: boolean;
  readonly controller: AbortController;
  readonly asked: Promise<void>;
  readonly replied: Promise<void>;
  readonly resolveAsked: () => void;
  readonly resolveReplied: () => void;
}

interface Lookup {
  readonly nonce: string;
  readonly sessionID: string;
  readonly controller: AbortController;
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
  private readonly lookups = new Map<string, Lookup>();
  private readonly rejections = new Set<Promise<void>>();
  private readonly rejectionController = new AbortController();
  private closing?: Promise<void>;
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
  }

  /** Answers one ACP permission request and returns the outcome the agent should apply. */
  async request(params: RequestPermissionRequest, turn: TurnContext): Promise<RequestPermissionOutcome> {
    if (turn.signal.aborted || this.closing !== undefined) return cancelled();

    const target = targetOf(params.toolCall, turn.cwd);
    logInfo("acp", `approval requested for ${target.action}: ${target.resources.join(", ")}`);

    const nonce = crypto.randomUUID();
    const asked = deferred<void>();
    const replied = deferred<void>();
    const controller = new AbortController();
    const abort = untilAbort(controller.signal);
    const cancellation = abort.promise.then(() => "cancelled" as const);
    const waiter: Waiter = {
      nonce,
      sessionID: turn.sessionID,
      asserted: false,
      controller,
      asked: asked.promise,
      replied: replied.promise,
      resolveAsked: asked.resolve,
      resolveReplied: replied.resolve,
    };
    const onAbort = () => this.cancelWaiter(waiter);
    this.waiters.set(nonce, waiter);
    turn.signal.addEventListener("abort", onAbort, { once: true });

    let waiting = false;
    try {
      try {
        await Promise.race([this.ensureAsk(turn.sessionID, target.action, controller.signal), cancellation]);
      } catch (error) {
        if (!controller.signal.aborted) {
          logWarn("acp", `could not add an ask rule for ${target.action}: ${messageOf(error)}`);
        }
        return cancelled();
      }
      if (controller.signal.aborted) return cancelled();

      const explanation = approvalMessage(params, turn);
      const input = {
        sessionID: turn.sessionID,
        action: target.action,
        resources: target.resources,
        // The assertion schema accepts a missing save key.
        ...(target.save.length > 0 ? { save: target.save } : {}),
        metadata: {
          acpRequest: nonce,
          ...(turn.taskID === undefined ? {} : { acpTaskID: turn.taskID }),
          ...(turn.taskName === undefined ? {} : { acpTaskName: turn.taskName }),
          ...(explanation.length > 0 ? { acpMessage: explanation } : {}),
        },
      };

      let assertionSettled = false;
      const settled = (async () => {
        try {
          waiter.asserted = true;
          await this.ctx.permission.assert(input);
          return { allowed: true as const };
        } catch (error) {
          return { allowed: false as const, error };
        } finally {
          assertionSettled = true;
        }
      })();

      const first = await Promise.race([waiter.asked.then(() => "asked" as const), settled, cancellation]);
      if (controller.signal.aborted || first === "cancelled") return cancelled();

      if (first === "asked" && !assertionSettled) {
        waiting = true;
        turn.onWaiting?.("approval");
      }
      const result = first === "asked" ? await Promise.race([settled, cancellation]) : first;
      if (controller.signal.aborted || result === "cancelled") return cancelled();
      if (!result.allowed) {
        logInfo("acp", `approval rejected: ${messageOf(result.error)}`);
        return option(params, "reject");
      }

      if (first === "asked" && waiter.reply === undefined) {
        const timer = new AbortController();
        try {
          await Promise.race([waiter.replied, cancellation, delay(REPLY_EVENT_TIMEOUT_MS, timer.signal)]);
        } finally {
          timer.abort();
        }
      }
      if (controller.signal.aborted) return cancelled();
      return option(params, waiter.reply === "once" || waiter.reply === undefined ? "allow" : waiter.reply);
    } finally {
      this.waiters.delete(nonce);
      abort.dispose();
      turn.signal.removeEventListener("abort", onAbort);
      if (waiting) turn.onSettled?.("approval");
    }
  }

  cancelSession(sessionID: string): void {
    for (const waiter of this.waiters.values()) {
      if (waiter.sessionID === sessionID) this.cancelWaiter(waiter);
    }
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;

    const finishRejections = async () => {
      if (this.rejections.size === 0) return;
      const timer = new AbortController();
      await Promise.race([Promise.all(this.rejections), delay(CLOSE_TIMEOUT_MS, timer.signal)]);
      timer.abort();
      this.rejectionController.abort();
      this.rejections.clear();
    };

    this.closing = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([
        finishRejections(),
        this.hook.then((registration) => registration?.dispose()),
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    });
    for (const lookup of this.lookups.values()) lookup.controller.abort();
    this.lookups.clear();
    for (const waiter of this.waiters.values()) this.cancelWaiter(waiter);
    return this.closing;
  }

  /**
   * Reads the rules on every request because another client can replace the
   * session's ask rules between requests.
   */
  private async ensureAsk(sessionID: string, action: string, signal: AbortSignal): Promise<void> {
    const session = await this.ctx.session.get({ sessionID }, { signal });
    signal.throwIfAborted();
    const rules = session.permissions ?? [];
    const exists = rules.some((rule) => rule.action === action && rule.resource === "*" && rule.effect === "ask");
    if (exists) return;

    await this.ctx.session.update(
      { sessionID, permissions: [...rules, { action, resource: "*", effect: "ask" }] },
      { signal },
    );
  }

  asked(sessionID: string, requestID: string, nonce: unknown): void {
    if (typeof nonce !== "string") return;

    const lookup = this.lookups.get(nonce);
    if (lookup?.sessionID === sessionID) {
      this.rejectLookup(lookup, requestID);
      return;
    }
    const waiter = this.waiters.get(nonce);
    if (waiter?.sessionID !== sessionID || waiter.controller.signal.aborted || waiter.requestID !== undefined) return;
    waiter.requestID = requestID;
    waiter.resolveAsked();
  }

  replied(sessionID: string, requestID: string, reply: Reply): void {
    for (const waiter of this.waiters.values()) {
      if (waiter.sessionID !== sessionID || waiter.requestID !== requestID) continue;
      if (waiter.reply === undefined) {
        waiter.reply = reply;
        waiter.resolveReplied();
      }
      break;
    }
  }

  private cancelWaiter(waiter: Waiter): void {
    if (waiter.controller.signal.aborted) return;
    waiter.controller.abort();
    if (!waiter.asserted) return;

    if (waiter.requestID !== undefined) {
      this.rejectCard(waiter.sessionID, waiter.requestID);
      return;
    }
    if (this.closing !== undefined) return;

    const lookup = { nonce: waiter.nonce, sessionID: waiter.sessionID, controller: new AbortController() };
    this.lookups.set(lookup.nonce, lookup);
    void delay(LOOKUP_WINDOW_MS, lookup.controller.signal).then(() => {
      if (this.lookups.delete(lookup.nonce)) lookup.controller.abort();
    });
    void this.rejectByLookup(lookup);
  }

  private async rejectByLookup(lookup: Lookup): Promise<void> {
    const { sessionID, nonce, controller } = lookup;
    const { signal } = controller;
    for (const wait of [0, 250, 1_000]) {
      if (wait > 0) await delay(wait, signal);
      if (signal.aborted) return;

      try {
        const requests = await this.ctx.permission.list({ sessionID }, { signal });
        const request = requests.find(
          (item) => item.sessionID === sessionID && item.metadata?.["acpRequest"] === nonce,
        );
        if (request === undefined) continue;

        this.rejectLookup(lookup, request.id);
        return;
      } catch (error) {
        if (!signal.aborted && !isGone(error)) {
          logWarn("acp", `could not find approval for session ${sessionID}: ${messageOf(error)}`);
        }
        return;
      }
    }
  }

  private rejectLookup(lookup: Lookup, requestID: string): void {
    if (!this.lookups.delete(lookup.nonce)) return;
    lookup.controller.abort();
    this.rejectCard(lookup.sessionID, requestID);
  }

  private rejectCard(sessionID: string, requestID: string): void {
    const { signal } = this.rejectionController;
    const rejection = (async () => {
      try {
        await this.ctx.permission.reply({ sessionID, requestID, decision: "reject" }, { signal });
      } catch (error) {
        if (!signal.aborted && !isGone(error)) {
          logWarn("acp", `could not reject approval ${requestID} for session ${sessionID}: ${messageOf(error)}`);
        }
      }
    })().finally(() => {
      this.rejections.delete(rejection);
    });
    this.rejections.add(rejection);
  }
}

function isGone(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const tag = "_tag" in error ? error._tag : "name" in error ? error.name : undefined;
  return tag === "PermissionNotFoundError" || tag === "SessionNotFoundError";
}

/**
 * Returns the agent's own explanation of the operation, or "" when it sent none.
 *
 * Only the free-form text is forwarded: the card already shows the action and
 * resources, and its three buttons express OpenCode's decisions rather than the
 * agent's ACP options.
 */
function approvalMessage(params: RequestPermissionRequest, turn: TurnContext): string {
  const detail = (params.toolCall.content ?? [])
    .flatMap((item) => (item.type === "content" && item.content.type === "text" ? [item.content.text.trim()] : []))
    .filter((text) => text.length > 0)
    .join("\n");
  if (turn.taskName === undefined || turn.taskName.length === 0) return detail;
  return [`[ACP task · ${turn.taskName}]`, detail].filter((text) => text.length > 0).join("\n");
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
