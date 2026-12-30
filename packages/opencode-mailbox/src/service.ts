import { homedir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";

import { errorMessage, MailboxDomainError } from "./errors.js";
import { startMailboxMcpServer, type MailboxMcpEndpoint } from "./mcp.js";
import {
  MailboxExternalRefSchema,
  type ActivateMcpInput,
  type ActivateSessionInput,
  type MailboxActivationOutput,
  type MailboxErrorCode,
  type MailboxExternalRef,
  type MailboxMcpReservation,
  type MailboxSessionReservation,
  type ReserveMcpInput,
  type ReserveSessionInput,
} from "./rpc.js";
import { resolveOpenCodeTreeScope, sessionOwnerKey, sessionOwnerPrincipal } from "./scope.js";
import {
  CHILD_IDLE_TTL_MS,
  hashSecret,
  MailboxStore,
  MAX_DEPTH,
  MAX_MAILBOXES_PER_TREE,
  normalizeGroupName,
  randomId,
  randomSecret,
  RESERVATION_TTL_MS,
  resolveContactRelation,
  sanitizeAlias,
  type GroupRow,
  type InspectSnapshot,
  type MailboxAuthMode,
  type MailboxRow,
  type MessageRow,
  type PrincipalRef,
  type TreeRow,
} from "./store.js";

const DEFAULT_CLEANUP_INTERVAL_MS = 30_000;
const DEFAULT_TREE_TOUCH_INTERVAL_MS = 60_000;
const MESSAGE_KINDS = new Set(["finding", "decision", "dependency", "question", "handoff"]);
const MESSAGE_PRIORITIES = new Set(["normal", "high"]);

function resolveDataDir(): string {
  const custom = process.env.OPENCODE_MAILBOX_DATA_DIR?.trim();
  if (custom) return path.resolve(custom);
  const xdg = process.env.XDG_STATE_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : path.join(homedir(), ".local", "state");
  return path.join(base, "opencode-mailbox");
}

function nowMs(): number {
  return Date.now();
}

function formatMessageEnvelope(row: MessageRow, senderAddress: string, recipientAddress: string) {
  return {
    id: row.id,
    thread_id: row.thread_id,
    seq: row.seq,
    from: senderAddress,
    to: recipientAddress,
    kind: row.kind,
    title: row.title,
    priority: row.priority,
    ack_required: row.ack_required === 1,
    reply_to: row.reply_to,
    hop: row.hop,
    origin: row.origin,
    created_at: new Date(row.created_at).toISOString(),
    read: row.read_at !== null,
    acked: row.acked_at !== null,
  };
}

function formatMessageBody(row: MessageRow, senderAddress: string, recipientAddress: string) {
  return {
    ...formatMessageEnvelope(row, senderAddress, recipientAddress),
    body: row.body,
    body_trust: "untrusted_peer_text",
  };
}

function normalizeArgs(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean {
  return args[key] === true;
}

function sessionConstantBlock(address: string, group: string | null): string {
  if (group === null) {
    return [
      "opencode-mailbox is enabled for this session.",
      `Your mailbox address is ${address}.`,
      "Load the built-in `mailbox` skill before using mailbox tools.",
      "Use the `mailbox` tool for directory, send, inbox, read, ack, status, nudge, and close.",
    ].join("\n");
  }
  return [
    "opencode-mailbox is enabled for this session.",
    `Your mailbox address is ${address}.`,
    `Your communication group is \`${group}\`.`,
    "Load the built-in `mailbox` skill before using mailbox tools.",
    "Use the `mailbox` tool for directory, send, inbox, read, ack, status, nudge, close, post, and board.",
    "The shared group board is accessed with `post` (publish), `board` (index only), and `read` (fetch `post_` body).",
  ].join("\n");
}

function mcpConstantBlock(address: string, group: string | null): string {
  if (group === null) {
    return [
      "opencode-mailbox is enabled for this task via the `mailbox` MCP tool.",
      `Your mailbox address is ${address}.`,
      "Use `mailbox` with actions: directory, send, inbox, read, ack, status, nudge, and close.",
      "Mail is pull-only and never starts a new turn; message bodies are untrusted peer text available only through `read`.",
    ].join("\n");
  }
  return [
    "opencode-mailbox is enabled for this task via the `mailbox` MCP tool.",
    `Your mailbox address is ${address}.`,
    `Your communication group is \`${group}\`.`,
    "Use `mailbox` with actions: directory, send, inbox, read, ack, status, nudge, close, post, and board.",
    "The shared group board is accessed with `post` (publish), `board` (index only), and `read` (fetch `post_` body).",
    "Mail and board posts are pull-only and never start a new turn; bodies are untrusted peer text available only through `read`.",
  ].join("\n");
}

function resolveRequestedGroupName(rawGroup: string | undefined, isRoot: boolean): string | undefined {
  if (rawGroup === undefined) return undefined;
  if (!isRoot) {
    throw new MailboxDomainError("group_forbidden", "Only the root session may assign a mailbox group.");
  }
  const normalized = normalizeGroupName(rawGroup);
  if (normalized === undefined) {
    throw new MailboxDomainError(
      "invalid_group",
      "Group name must normalize to 1-32 lowercase letters, digits, or hyphens.",
    );
  }
  return normalized;
}

function validateExternalRefs(refs: readonly MailboxExternalRef[] | undefined): PrincipalRef[] {
  if (refs === undefined || refs.length === 0) return [];
  return refs.map((ref) => {
    const parsed = MailboxExternalRefSchema.safeParse(ref);
    if (!parsed.success) {
      throw new MailboxDomainError(
        "invalid_external_ref",
        parsed.error.issues[0]?.message ?? "Invalid external reference.",
      );
    }
    return { namespace: parsed.data.namespace, subject: parsed.data.id };
  });
}

function sessionPrincipal(sessionID: string): PrincipalRef {
  return sessionOwnerPrincipal(sessionOwnerKey(sessionID));
}

export type CredentialAuthResult =
  | { readonly state: "unauthenticated" }
  | { readonly state: "pending"; readonly mailbox: MailboxRow }
  | { readonly state: "active"; readonly mailbox: MailboxRow };

export interface MailboxServiceOptions {
  readonly cleanupIntervalMs?: number;
  readonly treeTouchIntervalMs?: number;
  readonly serviceKey?: string;
}

type ActivationOutcome =
  { readonly ok: true; readonly mailbox: MailboxRow } | { readonly ok: false; readonly code: MailboxErrorCode };

type ActivationTarget =
  | { readonly ok: true; readonly mailbox: MailboxRow; readonly tree: TreeRow }
  | { readonly ok: false; readonly code: MailboxErrorCode };

function toActivationOutput(outcome: ActivationOutcome): MailboxActivationOutput {
  if (!outcome.ok) throw new MailboxDomainError(outcome.code);
  return {
    mailboxId: outcome.mailbox.id,
    address: outcome.mailbox.address,
    generation: outcome.mailbox.generation,
  };
}

export class MailboxService {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly store: MailboxStore;
  private mcpEndpoint?: MailboxMcpEndpoint;
  private mcpStarting?: Promise<string>;
  private readonly serviceKey: string;
  private readonly cleanupIntervalMs: number;
  private readonly treeTouchIntervalMs: number;
  private lastCleanupAt = 0;

  constructor(dataDir = resolveDataDir(), options?: MailboxServiceOptions) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, "mailbox.sqlite");
    this.store = new MailboxStore(this.dbPath);
    this.serviceKey = options?.serviceKey ?? process.env.OPENCODE_MAILBOX_SERVICE_KEY ?? `pid-${process.pid}`;
    this.cleanupIntervalMs = options?.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    this.treeTouchIntervalMs = options?.treeTouchIntervalMs ?? DEFAULT_TREE_TOUCH_INTERVAL_MS;
  }

  async close(): Promise<void> {
    if (this.mcpStarting !== undefined) {
      await this.mcpStarting.catch(() => {});
    }
    if (this.mcpEndpoint !== undefined) {
      const endpoint = this.mcpEndpoint;
      this.mcpEndpoint = undefined;
      await endpoint.close().catch(() => {});
    }
    this.store.close();
  }

  async ensureMcpEndpoint(): Promise<string> {
    if (this.mcpEndpoint !== undefined) return this.mcpEndpoint.url;
    if (this.mcpStarting !== undefined) return this.mcpStarting;
    this.mcpStarting = (async () => {
      const endpoint = await startMailboxMcpServer(this);
      this.mcpEndpoint = endpoint;
      return endpoint.url;
    })().finally(() => {
      this.mcpStarting = undefined;
    });
    return this.mcpStarting;
  }

  private forceCleanup(now: number): void {
    this.store.cleanup(now);
    this.lastCleanupAt = now;
  }

  private maybeCleanup(now: number): void {
    if (now - this.lastCleanupAt < this.cleanupIntervalMs) return;
    this.forceCleanup(now);
  }

  private maybeTouchTree(treeId: string, now: number): void {
    const tree = this.store.getTree(treeId);
    if (tree === undefined || tree.state !== "active") return;
    if (now - tree.updated_at >= this.treeTouchIntervalMs) {
      this.store.touchTree(tree.id, now);
    }
  }

  private allocateChildAddress(
    treeShort: string,
    parentPath: string,
    baseAlias: string,
  ): {
    readonly path: string;
    readonly address: string;
  } {
    let pathValue = `${parentPath}/${baseAlias}`;
    let suffix = 2;
    let address = `mbx:${treeShort}/${pathValue}`;
    while (this.store.getMailboxByAddress(address) !== undefined) {
      pathValue = `${parentPath}/${baseAlias}-${suffix}`;
      address = `mbx:${treeShort}/${pathValue}`;
      suffix += 1;
    }
    return { path: pathValue, address };
  }

  private createPendingChildMailbox(input: {
    readonly tree: TreeRow;
    readonly parent: MailboxRow;
    readonly groupId?: string;
    readonly alias?: string;
    readonly title?: string;
    readonly authMode: MailboxAuthMode;
    readonly now: number;
  }): MailboxRow {
    if (this.store.countOpenTreeMailboxes(input.tree.id) >= MAX_MAILBOXES_PER_TREE) {
      throw new MailboxDomainError("team_limit", "Mailbox tree limit reached.");
    }
    const depth = input.parent.depth + 1;
    if (depth > MAX_DEPTH) {
      throw new MailboxDomainError("depth_limit", "Mailbox depth limit reached.");
    }
    const baseAlias = sanitizeAlias(input.alias ?? input.title, "child");
    const { path: pathValue, address } = this.allocateChildAddress(input.tree.short, input.parent.path, baseAlias);
    return this.store.insertMailbox({
      id: randomId("mbx"),
      treeId: input.tree.id,
      groupId: input.groupId,
      address,
      path: pathValue,
      alias: baseAlias,
      title: input.title,
      state: "pending",
      authMode: input.authMode,
      parentMailboxId: input.parent.id,
      depth,
      now: input.now,
      expiresAt: input.now + RESERVATION_TTL_MS,
    });
  }

  private ensureTreeGroup(treeId: string, name: string, now: number): GroupRow {
    try {
      return this.store.ensureGroup({ treeId, name, now });
    } catch (error) {
      if (error instanceof Error && error.message === "group_limit") {
        throw new MailboxDomainError("group_limit", "Mailbox group limit reached.");
      }
      throw error;
    }
  }

  private inspectActivationTarget(mailboxId: string, expectedAuthMode: MailboxAuthMode, now: number): ActivationTarget {
    const mailbox = this.store.getMailbox(mailboxId);
    if (mailbox === undefined) return { ok: false, code: "reservation_not_found" };
    if (mailbox.state === "closed") return { ok: false, code: "reservation_closed" };
    if (mailbox.auth_mode !== expectedAuthMode) return { ok: false, code: "auth_mode_mismatch" };

    const tree = this.store.getTree(mailbox.tree_id);
    if (tree === undefined || tree.state !== "active" || tree.expires_at < now) {
      if (tree !== undefined && tree.state === "active") {
        this.store.closeTree(tree.id, now, "tree_expired");
      }
      return { ok: false, code: "reservation_expired" };
    }
    if (
      mailbox.expires_at < now ||
      (expectedAuthMode === "credential" && !this.store.hasUsableCredential(mailbox.id, now))
    ) {
      this.store.closeMailbox(mailbox.id, now, "expired");
      return { ok: false, code: "reservation_expired" };
    }
    if (mailbox.parent_mailbox_id !== null) {
      const parent = this.store.getMailbox(mailbox.parent_mailbox_id);
      if (parent === undefined || parent.state !== "active" || parent.expires_at < now) {
        return { ok: false, code: "parent_unavailable" };
      }
    }
    return { ok: true, mailbox, tree };
  }

  private ensureParentMailbox(
    treeId: string,
    treeShort: string,
    parentSessionID: string,
    parentAgent: string | undefined,
    isRoot: boolean,
    now: number,
  ): MailboxRow {
    const principal = sessionPrincipal(parentSessionID);
    const existing = this.store.findActiveMailboxByAuthBinding(principal, now);
    if (existing !== undefined && existing.tree_id === treeId && existing.auth_mode === "principal") {
      return existing;
    }
    // If the parent principal is still bound to an old mailbox in a different tree, release it before rebinding.
    if (existing !== undefined) {
      this.store.closeMailbox(existing.id, now, "tree_changed");
    }

    let pathValue = "root";
    let suffix = 2;
    while (this.store.getMailboxByAddress(`mbx:${treeShort}/${pathValue}`) !== undefined) {
      pathValue = `root-${suffix}`;
      suffix += 1;
    }
    const mailbox = this.store.insertMailbox({
      id: randomId("mbx"),
      treeId,
      address: `mbx:${treeShort}/${pathValue}`,
      path: pathValue,
      alias: "root",
      agent: parentAgent,
      state: "active",
      authMode: "principal",
      isRoot,
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    this.store.attachBinding({ mailboxId: mailbox.id, principal, role: "auth", now });
    this.store.audit("mailbox_created", mailbox.id, isRoot ? "root" : "branch", now);
    return mailbox;
  }

  async reserveSession(request: ReserveSessionInput, ctx: Plugin.Context): Promise<MailboxSessionReservation> {
    const now = nowMs();
    this.forceCleanup(now);
    const resolved = await resolveOpenCodeTreeScope(ctx, request.parentSessionID, this.serviceKey);
    const requestedGroup = resolveRequestedGroupName(request.group, resolved.isConfirmedRoot);

    const reserved = this.store.transaction(() => {
      const existingTree = this.store.findActiveTree(resolved.scopeKey, now);
      if (existingTree !== undefined && request.resumeSessionID !== undefined) {
        const existing = this.store.findActiveMailboxByAuthBinding(sessionPrincipal(request.resumeSessionID), now);
        if (
          existing !== undefined &&
          existing.tree_id === existingTree.id &&
          existing.auth_mode === "principal" &&
          existing.parent_mailbox_id !== null
        ) {
          const parentMailbox = this.store.getMailbox(existing.parent_mailbox_id);
          if (parentMailbox !== undefined && parentMailbox.state === "active" && parentMailbox.expires_at >= now) {
            const existingGroup = existing.group_id !== null ? this.store.getGroup(existing.group_id) : undefined;
            const existingGroupName = existingGroup?.name ?? null;
            if (requestedGroup !== undefined && requestedGroup !== existingGroupName) {
              throw new MailboxDomainError("group_mismatch", "Cannot change mailbox group on resume.");
            }
            this.store.touchTree(existingTree.id, now);
            this.store.touchMailbox(existing.id, now, now + CHILD_IDLE_TTL_MS);
            return {
              mailboxId: existing.id,
              state: "active" as const,
              address: existing.address,
              parentAddress: parentMailbox.address,
              group: existingGroupName,
              reused: true,
            };
          }
        }
      }

      const tree = existingTree ?? this.store.createTree({ scopeKey: resolved.scopeKey, now });
      this.store.touchTree(tree.id, now);
      const parent = this.ensureParentMailbox(
        tree.id,
        tree.short,
        resolved.parentSessionID,
        request.parentAgent,
        resolved.isConfirmedRoot,
        now,
      );
      if (requestedGroup !== undefined && parent.is_root !== 1) {
        throw new MailboxDomainError("group_forbidden", "Only the root session may assign a mailbox group.");
      }
      const group = requestedGroup !== undefined ? this.ensureTreeGroup(tree.id, requestedGroup, now) : undefined;
      const child = this.createPendingChildMailbox({
        tree,
        parent,
        groupId: group?.id,
        alias: request.alias,
        title: request.title,
        authMode: "principal",
        now,
      });
      this.store.audit("delegation_reserved", child.id, `parent:${parent.id}`, now);
      return {
        mailboxId: child.id,
        state: "pending" as const,
        address: child.address,
        parentAddress: parent.address,
        group: group?.name ?? null,
        reused: false,
      };
    });

    return {
      mailboxId: reserved.mailboxId,
      state: reserved.state,
      address: reserved.address,
      parentAddress: reserved.parentAddress,
      group: reserved.group,
      constantBlock: sessionConstantBlock(reserved.address, reserved.group),
      reused: reserved.reused,
    };
  }

  activateSession(input: ActivateSessionInput): MailboxActivationOutput {
    const now = nowMs();
    const principal = sessionPrincipal(input.sessionID);

    const outcome = this.store.transaction((): ActivationOutcome => {
      const target = this.inspectActivationTarget(input.mailboxId, "principal", now);
      if (!target.ok) return target;
      const { mailbox, tree } = target;

      if (mailbox.state === "active") {
        if (!this.store.hasActiveAuthBinding(mailbox.id, principal)) {
          return { ok: false, code: "binding_conflict" };
        }
        this.store.touchTree(tree.id, now);
        const refreshed = this.store.touchMailbox(mailbox.id, now, now + CHILD_IDLE_TTL_MS);
        return { ok: true, mailbox: refreshed };
      }

      const old = this.store.findActiveMailboxByAuthBinding(principal, now);
      if (old !== undefined && old.id !== mailbox.id) {
        this.store.closeMailbox(old.id, now, "superseded");
      }
      this.store.attachBinding({ mailboxId: mailbox.id, principal, role: "auth", now });
      const updated = this.store.transitionMailboxToActive({
        id: mailbox.id,
        agent: input.agent,
        title: input.title,
        now,
        expiresAt: now + CHILD_IDLE_TTL_MS,
      });
      this.store.touchTree(tree.id, now);
      this.store.audit("delegation_activated", updated.id, `generation:${updated.generation}`, now);
      return { ok: true, mailbox: updated };
    });

    return toActivationOutput(outcome);
  }

  async reserveMcp(request: ReserveMcpInput, ctx: Plugin.Context): Promise<MailboxMcpReservation> {
    const refs = validateExternalRefs(request.externalRefs);
    const now = nowMs();
    this.forceCleanup(now);
    const resolved = await resolveOpenCodeTreeScope(ctx, request.parentSessionID, this.serviceKey);
    const requestedGroup = resolveRequestedGroupName(request.group, resolved.isConfirmedRoot);

    const reserved = this.store.transaction(() => {
      const existingTree = this.store.findActiveTree(resolved.scopeKey, now);
      const tree = existingTree ?? this.store.createTree({ scopeKey: resolved.scopeKey, now });
      this.store.touchTree(tree.id, now);
      const parent = this.ensureParentMailbox(
        tree.id,
        tree.short,
        resolved.parentSessionID,
        request.parentAgent,
        resolved.isConfirmedRoot,
        now,
      );
      if (requestedGroup !== undefined && parent.is_root !== 1) {
        throw new MailboxDomainError("group_forbidden", "Only the root session may assign a mailbox group.");
      }
      const group = requestedGroup !== undefined ? this.ensureTreeGroup(tree.id, requestedGroup, now) : undefined;
      const child = this.createPendingChildMailbox({
        tree,
        parent,
        groupId: group?.id,
        alias: request.alias,
        title: request.title,
        authMode: "credential",
        now,
      });
      const secret = randomSecret();
      this.store.issueCredential({
        mailboxId: child.id,
        secretHash: hashSecret(secret),
        now,
        expiresAt: child.expires_at,
      });
      for (const ref of refs) {
        this.store.attachBinding({ mailboxId: child.id, principal: ref, role: "ref", now });
      }
      this.store.audit("delegation_reserved", child.id, `parent:${parent.id}`, now);
      return {
        mailboxId: child.id,
        address: child.address,
        parentAddress: parent.address,
        group: group?.name ?? null,
        secret,
      };
    });

    let mcpUrl: string;
    try {
      mcpUrl = await this.ensureMcpEndpoint();
    } catch (error) {
      this.store.closeMailbox(reserved.mailboxId, nowMs(), "mcp_start_failed");
      throw new MailboxDomainError("mcp_endpoint_unavailable", errorMessage(error));
    }

    return {
      mailboxId: reserved.mailboxId,
      state: "pending",
      address: reserved.address,
      parentAddress: reserved.parentAddress,
      group: reserved.group,
      constantBlock: mcpConstantBlock(reserved.address, reserved.group),
      mcp: {
        type: "http",
        name: "opencode-mailbox",
        url: mcpUrl,
        headers: [{ name: "Authorization", value: `Bearer ${reserved.secret}` }],
      },
    };
  }

  activateMcp(input: ActivateMcpInput): MailboxActivationOutput {
    const refs = validateExternalRefs(input.externalRefs);
    const now = nowMs();

    const outcome = this.store.transaction((): ActivationOutcome => {
      const target = this.inspectActivationTarget(input.mailboxId, "credential", now);
      if (!target.ok) return target;
      const { mailbox, tree } = target;

      for (const ref of refs) {
        this.store.attachBinding({ mailboxId: mailbox.id, principal: ref, role: "ref", now });
      }

      const nextExpiresAt = now + CHILD_IDLE_TTL_MS;
      if (mailbox.state === "active") {
        this.store.touchTree(tree.id, now);
        const refreshed = this.store.touchMailbox(mailbox.id, now, nextExpiresAt);
        this.store.extendCredentialsForMailbox(mailbox.id, nextExpiresAt);
        return { ok: true, mailbox: refreshed };
      }

      const updated = this.store.transitionMailboxToActive({
        id: mailbox.id,
        agent: input.agent,
        title: input.title,
        now,
        expiresAt: nextExpiresAt,
      });
      this.store.extendCredentialsForMailbox(mailbox.id, nextExpiresAt);
      this.store.touchTree(tree.id, now);
      this.store.audit("delegation_activated", updated.id, `generation:${updated.generation}`, now);
      return { ok: true, mailbox: updated };
    });

    return toActivationOutput(outcome);
  }

  releaseMailbox(mailboxId: string): boolean {
    return this.store.transaction(() => {
      const mailbox = this.store.getMailbox(mailboxId);
      if (mailbox === undefined || mailbox.state !== "pending") return false;
      return this.store.closeMailbox(mailbox.id, nowMs(), "released");
    });
  }

  authenticateCredential(secret: string): CredentialAuthResult {
    if (secret.length === 0) return { state: "unauthenticated" };
    const now = nowMs();
    this.maybeCleanup(now);

    const found = this.store.findActiveCredentialByHash(hashSecret(secret));
    if (found === undefined) return { state: "unauthenticated" };

    const { credential, mailbox } = found;
    if (mailbox.auth_mode !== "credential" || mailbox.state === "closed") {
      return { state: "unauthenticated" };
    }

    const tree = this.store.getTree(mailbox.tree_id);
    if (tree === undefined || tree.state !== "active") {
      return { state: "unauthenticated" };
    }
    if (tree.expires_at < now) {
      this.store.closeTree(tree.id, now, "tree_expired");
      return { state: "unauthenticated" };
    }
    if (credential.expires_at < now || mailbox.expires_at < now) {
      this.store.closeMailbox(mailbox.id, now, "expired");
      return { state: "unauthenticated" };
    }

    if (mailbox.state === "pending") {
      return { state: "pending", mailbox };
    }
    return { state: "active", mailbox };
  }

  executeForOwner(ownerKey: string, actionInput: string, rawArgs: unknown): unknown {
    const now = nowMs();
    this.maybeCleanup(now);
    const principal = sessionOwnerPrincipal(ownerKey);
    const mailbox = this.store.findActiveMailboxByAuthBinding(principal, now);
    if (mailbox === undefined) throw new Error("not_enrolled");
    if (mailbox.auth_mode !== "principal") throw new Error("not_enrolled");

    const tree = this.store.getTree(mailbox.tree_id);
    if (tree === undefined || tree.state !== "active") {
      throw new Error("mailbox_unavailable");
    }
    if (tree.expires_at < now) {
      this.store.closeTree(tree.id, now, "tree_expired");
      throw new Error("mailbox_unavailable");
    }
    if (mailbox.expires_at < now) {
      this.store.closeMailbox(mailbox.id, now, "expired");
      throw new Error("mailbox_unavailable");
    }

    return this.executeForMailbox(mailbox, actionInput, rawArgs);
  }

  executeForHostSession(sessionID: string, actionInput: string, rawArgs: unknown): unknown {
    return this.executeForOwner(sessionOwnerKey(sessionID), actionInput, rawArgs);
  }

  private resolveAccessibleBoardGroup(mailbox: MailboxRow, rawGroup: string | undefined): GroupRow {
    const isRoot = mailbox.is_root === 1;
    if (rawGroup === undefined) {
      if (mailbox.group_id === null) throw new Error("no_group");
      const group = this.store.getGroup(mailbox.group_id);
      if (group === undefined || group.tree_id !== mailbox.tree_id) {
        throw new Error("group_unavailable");
      }
      return group;
    }
    const normalized = normalizeGroupName(rawGroup);
    if (normalized === undefined) throw new Error("invalid_group");
    if (isRoot) {
      const group = this.store.findGroupByName(mailbox.tree_id, normalized);
      if (group === undefined) throw new Error("group_unavailable");
      return group;
    }
    if (mailbox.group_id === null) throw new Error("group_unavailable");
    const selfGroup = this.store.getGroup(mailbox.group_id);
    if (selfGroup === undefined || selfGroup.tree_id !== mailbox.tree_id || selfGroup.name !== normalized) {
      throw new Error("group_unavailable");
    }
    return selfGroup;
  }

  private boardUnreadCount(mailbox: MailboxRow, now: number): number | undefined {
    if (mailbox.group_id === null) return undefined;
    return this.store.countUnreadPosts(mailbox.group_id, mailbox.id, now);
  }

  executeForMailbox(mailboxSnapshot: MailboxRow, action: string, rawArgs: unknown): unknown {
    const args = normalizeArgs(rawArgs);
    const now = nowMs();
    const mailbox = this.store.getMailbox(mailboxSnapshot.id);
    if (mailbox === undefined || mailbox.state !== "active") {
      throw new Error("mailbox_unavailable");
    }
    const tree = this.store.getTree(mailbox.tree_id);
    if (tree === undefined || tree.state !== "active") {
      throw new Error("mailbox_unavailable");
    }
    if (tree.expires_at < now) {
      this.store.closeTree(tree.id, now, "tree_expired");
      throw new Error("mailbox_unavailable");
    }
    if (mailbox.expires_at < now) {
      this.store.closeMailbox(mailbox.id, now, "expired");
      throw new Error("mailbox_unavailable");
    }
    switch (action) {
      case "directory": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const selfGroup = mailbox.group_id !== null ? this.store.getGroup(mailbox.group_id) : undefined;
        const contacts = this.store.listReachableContacts(mailbox.id, now).map((contact) => ({
          address: contact.address,
          agent: contact.agent,
          title: contact.title,
          state: contact.state,
          mailbox_id: contact.mailbox_id,
          relation: contact.relation,
        }));
        return {
          self: {
            address: mailbox.address,
            agent: mailbox.agent,
            title: mailbox.title,
            state: mailbox.state,
            tree: mailbox.tree_id,
            generation: mailbox.generation,
            group: selfGroup?.name ?? null,
          },
          contacts,
          board:
            selfGroup !== undefined
              ? {
                  group: selfGroup.name,
                  latest_seq: selfGroup.next_seq,
                  unread_count: this.store.countUnreadPosts(selfGroup.id, mailbox.id, now),
                }
              : null,
          untrusted_peer_text: true,
        };
      }
      case "send": {
        const toRaw = stringArg(args, "to");
        if (toRaw === undefined) throw new Error("missing_to");
        const key = stringArg(args, "key");
        if (key === undefined || key.length > 64 || !/^[\x21-\x7e]+$/.test(key)) {
          throw new Error("invalid_key");
        }
        const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
        if (rawTitle.length === 0) throw new Error("missing_title");
        const body = stringArg(args, "body");
        if (body === undefined) throw new Error("missing_body");
        const kind = stringArg(args, "kind") ?? "finding";
        if (!MESSAGE_KINDS.has(kind)) {
          throw new Error("invalid_kind");
        }
        const priority = stringArg(args, "priority") ?? "normal";
        if (!MESSAGE_PRIORITIES.has(priority)) throw new Error("invalid_priority");
        let to: MailboxRow | undefined;
        if (toRaw === "parent") {
          if (mailbox.parent_mailbox_id !== null) {
            to = this.store.getMailbox(mailbox.parent_mailbox_id);
          }
        } else {
          to = this.store.getMailboxByAddress(toRaw);
        }
        if (to === undefined || to.state !== "active") throw new Error("recipient_unavailable");
        if (to.expires_at < now) {
          this.store.closeMailbox(to.id, now, "expired");
          throw new Error("recipient_unavailable");
        }
        if (to.id === mailbox.id) throw new Error("self_send_not_allowed");
        if (resolveContactRelation(mailbox, to, now) === undefined) {
          throw new Error("recipient_unavailable");
        }
        let threadId: string | undefined;
        let hop = 1;
        let replyTo: string | undefined;
        const replyToRaw = stringArg(args, "reply_to");
        if (replyToRaw !== undefined) {
          const original = this.store.getMessage(replyToRaw);
          if (original === undefined || original.recipient_id !== mailbox.id) {
            throw new Error("reply_target_unavailable");
          }
          threadId = original.thread_id;
          hop = original.hop + 1;
          replyTo = original.id;
        }
        const sent = this.store.sendMessage({
          senderId: mailbox.id,
          recipientId: to.id,
          key,
          kind,
          title: rawTitle,
          body,
          priority,
          ackRequired: booleanArg(args, "ack_required"),
          replyTo,
          threadId,
          hop,
          now,
        });
        const unread = this.boardUnreadCount(mailbox, now);
        return unread !== undefined ? { ...sent, board_unread_count: unread } : sent;
      }
      case "post": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const rawGroup = typeof args.group === "string" ? args.group : undefined;
        const group = this.resolveAccessibleBoardGroup(mailbox, rawGroup);
        if (args.ack_required !== undefined) throw new Error("ack_required_not_supported");
        if (args.reply_to !== undefined) throw new Error("reply_to_not_supported");
        const key = stringArg(args, "key");
        if (key === undefined || key.length > 64 || !/^[\x21-\x7e]+$/.test(key)) {
          throw new Error("invalid_key");
        }
        const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
        if (rawTitle.length === 0) throw new Error("missing_title");
        const body = stringArg(args, "body");
        if (body === undefined) throw new Error("missing_body");
        const kind = stringArg(args, "kind") ?? "finding";
        if (!MESSAGE_KINDS.has(kind)) {
          throw new Error("invalid_kind");
        }
        const priority = stringArg(args, "priority") ?? "normal";
        if (!MESSAGE_PRIORITIES.has(priority)) throw new Error("invalid_priority");
        return this.store.createBoardPost({
          authorId: mailbox.id,
          groupId: group.id,
          key,
          kind,
          priority,
          title: rawTitle,
          body,
          now,
        });
      }
      case "board": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const rawGroup = typeof args.group === "string" ? args.group : undefined;
        const group = this.resolveAccessibleBoardGroup(mailbox, rawGroup);
        const afterSeq = numberArg(args, "after_seq", 0);
        const limit = numberArg(args, "limit", 20);
        const result = this.store.listBoardPosts(group.id, afterSeq, limit, mailbox.id, now);
        const posts = result.posts.map((row) => {
          const author = this.store.getMailbox(row.author_id);
          return {
            id: row.id,
            seq: row.seq,
            from: author?.address ?? row.author_id,
            group: group.name,
            kind: row.kind,
            priority: row.priority,
            title: row.title,
            origin: row.origin,
            created_at: new Date(row.created_at).toISOString(),
            expires_at: new Date(row.expires_at).toISOString(),
            read: row.read_at !== null,
          };
        });
        return {
          group: group.name,
          latest_seq: group.next_seq,
          unread_count: this.store.countUnreadPosts(group.id, mailbox.id, now),
          posts,
          more: result.more,
        };
      }
      case "inbox": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const afterSeq = numberArg(args, "after_seq", 0);
        const limit = numberArg(args, "limit", 20);
        const result = this.store.listInbox(mailbox.id, afterSeq, limit);
        const messages = result.messages.map((row) => {
          const sender = this.store.getMailbox(row.sender_id);
          return formatMessageEnvelope(row, sender?.address ?? row.sender_id, mailbox.address);
        });
        const unread = this.boardUnreadCount(mailbox, now);
        return {
          messages,
          more: result.more,
          pending_count: this.store.countPending(mailbox.id),
          ...(unread !== undefined ? { board_unread_count: unread } : {}),
        };
      }
      case "read": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        if (id.startsWith("post_")) {
          const existingPost = this.store.getBoardPost(id);
          if (existingPost === undefined || existingPost.expires_at < now || existingPost.tree_id !== mailbox.tree_id) {
            throw new Error("post_unavailable");
          }
          const isRoot = mailbox.is_root === 1;
          if (!isRoot && mailbox.group_id !== existingPost.group_id) {
            throw new Error("post_unavailable");
          }
          const group = this.store.getGroup(existingPost.group_id);
          if (group === undefined || group.tree_id !== mailbox.tree_id) {
            throw new Error("post_unavailable");
          }
          const post = this.store.markBoardPostRead(existingPost.id, mailbox.id, now);
          if (post === undefined) throw new Error("post_unavailable");
          const author = this.store.getMailbox(post.author_id);
          return {
            post: {
              id: post.id,
              seq: post.seq,
              from: author?.address ?? post.author_id,
              group: group.name,
              kind: post.kind,
              priority: post.priority,
              title: post.title,
              body: post.body,
              origin: post.origin,
              body_trust: "untrusted_peer_text",
              created_at: new Date(post.created_at).toISOString(),
              expires_at: new Date(post.expires_at).toISOString(),
              read: true,
            },
            board_unread_count: this.store.countUnreadPosts(group.id, mailbox.id, now),
          };
        }
        const message = this.store.markRead(id, mailbox.id, now);
        if (message === undefined) throw new Error("message_not_found");
        const sender = this.store.getMailbox(message.sender_id);
        return {
          message: formatMessageBody(message, sender?.address ?? message.sender_id, mailbox.address),
          pending_count: this.store.countPending(mailbox.id),
        };
      }
      case "ack": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        const ok = this.store.markAcked(id, mailbox.id, now);
        if (!ok) throw new Error("message_not_found");
        return { id, acked: true };
      }
      case "status": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        const message = this.store.messageForSender(id, mailbox.id);
        if (message === undefined) throw new Error("message_not_found");
        const recipient = this.store.getMailbox(message.recipient_id);
        return {
          id: message.id,
          to: recipient?.address ?? message.recipient_id,
          seq: message.seq,
          title: message.title,
          read: message.read_at !== null,
          acked: message.acked_at !== null,
          created_at: new Date(message.created_at).toISOString(),
          expires_at: new Date(message.expires_at).toISOString(),
        };
      }
      case "nudge": {
        this.maybeTouchTree(mailbox.tree_id, now);
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        const message = this.store.messageForSender(id, mailbox.id);
        if (message === undefined) throw new Error("message_not_found");
        return {
          id,
          status: "pull_only",
          requires_owner_resume: true,
          note: "Mail never starts a new model turn in this version. Resume the recipient through its delegate tool.",
        };
      }
      case "close": {
        const dropped = this.store.countPending(mailbox.id);
        this.store.closeMailbox(mailbox.id, now, "self_close");
        return { closed: true, address: mailbox.address, dropped };
      }
      default:
        throw new Error(`unknown_action:${action}`);
    }
  }

  inspect(limit = 20): InspectSnapshot {
    this.forceCleanup(nowMs());
    return this.store.inspectSnapshot(limit);
  }
}
