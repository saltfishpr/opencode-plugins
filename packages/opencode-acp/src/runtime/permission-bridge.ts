import { randomUUID } from "node:crypto";
import type { PermissionAsked, PermissionSource } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";

import type {
  HostContext,
  PermissionOption,
  PermissionOptionKind,
  RequestPermissionOutcome,
  RequestPermissionRequest,
} from "../acp/index.js";
import { deferred, delay, type Deferred } from "../async.js";
import { logDebug } from "../log.js";

const CANCELLED_MESSAGE_ID_TTL_MS = 30_000;
const FALLBACK_POLL_DELAYS_MS = [50, 150, 350, 750, 1_500] as const;

const DEFAULT_CANCEL_REASON = "ACP task stopped";

export interface PermissionTaskContext {
  readonly taskId: string;
  readonly opencodeSessionId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly abortSignal: AbortSignal;
  readonly onPendingChange: (delta: 1 | -1) => void;
}

interface PendingPermission {
  readonly messageId: string;
  readonly taskId: string;
  readonly opencodeSessionId: string;
  requestID?: string;
  cancelled: boolean;
  cancelReason: string;
  hostRejected: boolean;
  readonly cancelDeferred: Deferred<void>;
}

interface CancelledMessageEntry {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly reason: string;
}

function sanitizeSegment(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || "tool";
}

function extractResources(request: RequestPermissionRequest): string[] {
  const fromLocations = (request.toolCall.locations ?? [])
    .map((location) => location.path.trim())
    .filter((path) => path.length > 0);
  if (fromLocations.length > 0) {
    return [...new Set(fromLocations)];
  }
  const fallback =
    request.toolCall.title?.trim() || request.toolCall.name?.trim() || request.toolCall.toolCallId.trim();
  return [fallback || "*"];
}

function extractToolMessageId(source: PermissionSource | undefined): string | undefined {
  return source?.type === "tool" ? source.messageID : undefined;
}

function pickOption(
  options: readonly PermissionOption[],
  preferredKinds: readonly PermissionOptionKind[],
): RequestPermissionOutcome {
  for (const kind of preferredKinds) {
    const match = options.find((option) => option.kind === kind);
    if (match !== undefined) {
      return { outcome: "selected", optionId: match.optionId };
    }
  }
  return { outcome: "cancelled" };
}

/**
 * Bridges ACP `session/request_permission` reverse requests to OpenCode's native
 * `ctx.permission.assert`, using isolated `source.messageID` values per request
 * so rejecting one ACP permission never cascades to sibling tasks or native tools.
 */
export class PermissionBridge {
  private readonly byMessageId = new Map<string, PendingPermission>();
  private readonly byTaskId = new Map<string, Set<PendingPermission>>();
  private readonly cancelledMessageIds = new Map<string, CancelledMessageEntry>();
  private disposed = false;

  constructor(private readonly ctx: Plugin.Context) {}

  onPermissionAsked(event: PermissionAsked): void {
    const messageId = extractToolMessageId(event.data.source);
    if (messageId === undefined) return;

    const pending = this.byMessageId.get(messageId);
    if (pending === undefined) {
      const remembered = this.cancelledMessageIds.get(messageId);
      if (remembered !== undefined) {
        this.clearCancelledMessageId(messageId);
        void this.rejectHostPermission(event.data.sessionID, event.data.id, remembered.reason);
      }
      return;
    }

    pending.requestID = event.data.id;

    if (pending.cancelled && !pending.hostRejected) {
      pending.hostRejected = true;
      this.clearCancelledMessageId(messageId);
      void this.rejectHostPermission(event.data.sessionID, event.data.id, pending.cancelReason);
    }
  }

  async requestPermission(
    taskContext: PermissionTaskContext,
    request: RequestPermissionRequest,
    hostCtx: HostContext,
  ): Promise<RequestPermissionOutcome> {
    if (this.disposed || hostCtx.signal.aborted || taskContext.abortSignal.aborted) {
      return { outcome: "cancelled" };
    }

    const nonce = randomUUID();
    const messageId = `acp_perm_${nonce}`;
    const pending: PendingPermission = {
      messageId,
      taskId: taskContext.taskId,
      opencodeSessionId: taskContext.opencodeSessionId,
      cancelled: false,
      cancelReason: DEFAULT_CANCEL_REASON,
      hostRejected: false,
      cancelDeferred: deferred<void>(),
    };

    this.byMessageId.set(messageId, pending);
    let taskSet = this.byTaskId.get(taskContext.taskId);
    if (taskSet === undefined) {
      taskSet = new Set();
      this.byTaskId.set(taskContext.taskId, taskSet);
    }
    taskSet.add(pending);

    const onAbort = (): void => {
      this.cancelPending(pending);
    };
    hostCtx.signal.addEventListener("abort", onAbort, { once: true });
    taskContext.abortSignal.addEventListener("abort", onAbort, { once: true });

    taskContext.onPendingChange(1);

    try {
      const toolKind = request.toolCall.kind ?? request.toolCall.name ?? "tool";
      const action = `acp.${sanitizeSegment(taskContext.agentId)}.${sanitizeSegment(toolKind)}`;
      const resources = extractResources(request);
      const hasAllowAlways = request.options.some((option) => option.kind === "allow_always");

      const metadata: Record<string, unknown> = {
        taskId: taskContext.taskId,
        agentId: taskContext.agentId,
        agentName: taskContext.agentName,
        toolCallId: request.toolCall.toolCallId,
        ...(request.toolCall.title ? { title: request.toolCall.title } : {}),
        ...(request.toolCall.kind ? { kind: request.toolCall.kind } : {}),
        ...(request.toolCall.rawInput !== undefined ? { input: request.toolCall.rawInput } : {}),
      };

      const assertResultPromise: Promise<
        { readonly status: "allowed" } | { readonly status: "rejected"; readonly error: unknown }
      > = this.ctx.permission
        .assert({
          sessionID: taskContext.opencodeSessionId,
          action,
          resources,
          ...(hasAllowAlways ? { save: resources } : {}),
          // Isolated messageID identifies this request and prevents OpenCode's reject cascade from cancelling sibling tasks or tools.
          source: {
            type: "tool",
            messageID: messageId,
            id: request.toolCall.toolCallId || nonce,
          },
          metadata,
        })
        .then(
          () => ({ status: "allowed" as const }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        );

      const raceResult = await Promise.race([
        assertResultPromise,
        pending.cancelDeferred.promise.then(() => ({ status: "cancelled" as const })),
      ]);

      if (raceResult.status === "cancelled" || pending.cancelled) {
        this.cancelPending(pending);
        return { outcome: "cancelled" };
      }

      // OpenCode persists "always allow" rules via `save`; map each resolved/rejected assert to a single-use ACP option.
      if (raceResult.status === "allowed") {
        return pickOption(request.options, ["allow_once", "allow_always"]);
      }

      return pickOption(request.options, ["reject_once", "reject_always"]);
    } finally {
      hostCtx.signal.removeEventListener("abort", onAbort);
      taskContext.abortSignal.removeEventListener("abort", onAbort);

      this.byMessageId.delete(messageId);
      const set = this.byTaskId.get(taskContext.taskId);
      if (set !== undefined) {
        set.delete(pending);
        if (set.size === 0) {
          this.byTaskId.delete(taskContext.taskId);
        }
      }
      taskContext.onPendingChange(-1);
    }
  }

  cancelAllForTask(taskId: string, reason = DEFAULT_CANCEL_REASON): void {
    const set = this.byTaskId.get(taskId);
    if (set === undefined) return;
    for (const pending of [...set]) {
      this.cancelPending(pending, reason);
    }
  }

  cancelAllForSession(opencodeSessionId: string): void {
    for (const pending of [...this.byMessageId.values()]) {
      if (pending.opencodeSessionId === opencodeSessionId) {
        this.cancelPending(pending);
      }
    }
  }

  cancelAll(): void {
    this.disposed = true;
    for (const pending of [...this.byMessageId.values()]) {
      this.cancelPending(pending);
    }
    for (const entry of this.cancelledMessageIds.values()) {
      clearTimeout(entry.timer);
    }
    this.cancelledMessageIds.clear();
  }

  private cancelPending(pending: PendingPermission, reason = DEFAULT_CANCEL_REASON): void {
    if (pending.cancelled) return;
    pending.cancelled = true;
    pending.cancelReason = reason;
    pending.cancelDeferred.resolve();

    if (pending.requestID !== undefined) {
      pending.hostRejected = true;
      void this.rejectHostPermission(pending.opencodeSessionId, pending.requestID, reason);
      return;
    }

    this.rememberCancelledMessageId(pending.messageId, reason);
    void this.pollAndRejectByMessageId(pending);
  }

  private rememberCancelledMessageId(messageId: string, reason: string): void {
    if (this.disposed) return;
    const existing = this.cancelledMessageIds.get(messageId);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      this.cancelledMessageIds.delete(messageId);
    }, CANCELLED_MESSAGE_ID_TTL_MS);
    timer.unref?.();
    this.cancelledMessageIds.set(messageId, { timer, reason });
  }

  private clearCancelledMessageId(messageId: string): void {
    const existing = this.cancelledMessageIds.get(messageId);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      this.cancelledMessageIds.delete(messageId);
    }
  }

  private async pollAndRejectByMessageId(pending: PendingPermission): Promise<void> {
    for (const waitMs of FALLBACK_POLL_DELAYS_MS) {
      if (pending.hostRejected || this.disposed || !this.cancelledMessageIds.has(pending.messageId)) return;
      await delay(waitMs);
      if (pending.hostRejected || this.disposed || !this.cancelledMessageIds.has(pending.messageId)) return;

      if (pending.requestID !== undefined) {
        pending.hostRejected = true;
        this.clearCancelledMessageId(pending.messageId);
        await this.rejectHostPermission(pending.opencodeSessionId, pending.requestID, pending.cancelReason);
        return;
      }

      try {
        const requests = await this.ctx.permission.list({ sessionID: pending.opencodeSessionId });
        const matched = requests.find((entry) => extractToolMessageId(entry.source) === pending.messageId);
        if (matched !== undefined) {
          if (pending.hostRejected || this.disposed || !this.cancelledMessageIds.has(pending.messageId)) return;
          pending.requestID = matched.id;
          pending.hostRejected = true;
          this.clearCancelledMessageId(pending.messageId);
          await this.rejectHostPermission(pending.opencodeSessionId, matched.id, pending.cancelReason);
          return;
        }
      } catch (error) {
        logDebug("acp", `could not list permissions while cancelling ${pending.messageId}: ${error}`);
      }
    }
  }

  private async rejectHostPermission(sessionID: string, requestID: string, message: string): Promise<void> {
    try {
      await this.ctx.permission.reply({
        sessionID,
        requestID,
        decision: "reject",
        message,
      });
    } catch (error) {
      logDebug("acp", `could not reject permission ${requestID}: ${error}`);
    }
  }
}
