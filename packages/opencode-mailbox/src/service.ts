import { homedir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";

import { startMailboxMcpServer, type MailboxMcpEndpoint } from "./mcp.js";
import type { MailboxActivateInput, MailboxReservation } from "./rpc.js";
import {
  CHILD_IDLE_TTL_MS,
  hashToken,
  MailboxStore,
  MAX_DEPTH,
  MAX_MAILBOXES_PER_TREE,
  randomId,
  randomToken,
  RESERVATION_TTL_MS,
  sanitizeAlias,
  type MailboxRow,
  type MessageRow,
} from "./store.js";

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

export interface MailboxDelegationInput {
  readonly parentSessionID: string;
  readonly parentAgent?: string;
  readonly kind: "native" | "acp";
  readonly sessionID?: string;
  readonly alias?: string;
  readonly title?: string;
}

export class MailboxService {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly store: MailboxStore;
  private mcpEndpoint?: MailboxMcpEndpoint;
  private mcpStarting?: Promise<string>;
  private readonly serviceKey = process.env.OPENCODE_MAILBOX_SERVICE_KEY ?? `pid-${process.pid}`;

  constructor(dataDir = resolveDataDir()) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, "mailbox.sqlite");
    this.store = new MailboxStore(this.dbPath);
  }

  async close(): Promise<void> {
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

  private resolveRootAndSession = async (
    ctx: Plugin.Context,
    parentSessionID: string,
  ): Promise<{
    readonly rootSessionID: string;
    readonly projectID: string;
    readonly directory: string;
    readonly parentSessionID: string;
  }> => {
    let cursor = parentSessionID;
    let root = parentSessionID;
    let projectID = String(ctx.location.project.id);
    let directory = String(ctx.location.directory);
    const seen = new Set<string>();
    for (let depth = 0; depth < 32; depth += 1) {
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const session = await ctx.session.get({ sessionID: cursor as never }).catch(() => undefined);
      if (session === undefined) break;
      root = String(session.id);
      projectID = String(session.projectID ?? projectID);
      directory = String(session.location.directory ?? directory);
      if (session.parentID === undefined) break;
      cursor = String(session.parentID);
    }
    return { rootSessionID: root, projectID, directory, parentSessionID };
  };

  private ensureParentMailbox(
    treeId: string,
    treeShort: string,
    parentSessionID: string,
    parentAgent: string | undefined,
    now: number,
  ): MailboxRow {
    const existing = this.store.findActiveBySession(parentSessionID);
    if (existing !== undefined && existing.tree_id === treeId) return existing;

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
      sessionId: parentSessionID,
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    this.store.audit("mailbox_created", mailbox.id, `root:${parentSessionID}`, now);
    return mailbox;
  }

  async reserveDelegation(request: MailboxDelegationInput, ctx: Plugin.Context): Promise<MailboxReservation> {
    const now = nowMs();
    this.store.cleanup(now);
    const resolved = await this.resolveRootAndSession(ctx, request.parentSessionID);
    const parentAgent = request.parentAgent;
    let parentToken: string | undefined;
    let reservation: {
      treeId: string;
      treeShort: string;
      childId: string;
      parentId: string;
      address: string;
      parentAddress: string;
      path: string;
      token?: string;
    };

    reservation = (() => {
      return this.store.transaction(() => {
        const existingTree = this.store.findTree(
          this.serviceKey,
          resolved.projectID,
          resolved.directory,
          resolved.rootSessionID,
        );
        if (
          existingTree !== undefined &&
          request.kind === "native" &&
          request.sessionID !== undefined &&
          request.sessionID.length > 0
        ) {
          const existing = this.store.findActiveBySession(request.sessionID);
          if (
            existing !== undefined &&
            existing.tree_id === existingTree.id &&
            existing.parent_mailbox_id !== null &&
            existing.expires_at >= now
          ) {
            const parentMailbox = this.store.getMailbox(existing.parent_mailbox_id);
            if (parentMailbox !== undefined && parentMailbox.state === "active") {
              this.store.touchTree(existingTree.id, now);
              this.store.touchMailbox(existing.id, now);
              return {
                treeId: existingTree.id,
                treeShort: existingTree.short,
                childId: existing.id,
                parentId: parentMailbox.id,
                address: existing.address,
                parentAddress: parentMailbox.address,
                path: existing.path,
              };
            }
          }
        }
        const tree =
          existingTree ??
          this.store.createTree({
            serviceKey: this.serviceKey,
            projectId: resolved.projectID,
            directory: resolved.directory,
            rootSessionId: resolved.rootSessionID,
            now,
          });
        this.store.touchTree(tree.id, now);
        const parent = this.ensureParentMailbox(tree.id, tree.short, resolved.parentSessionID, parentAgent, now);
        if (this.store.countTreeMailboxes(tree.id) >= MAX_MAILBOXES_PER_TREE) {
          throw new Error("team_limit");
        }
        const depth = parent.depth + 1;
        if (depth > MAX_DEPTH) {
          throw new Error("depth_limit");
        }
        const baseAlias = sanitizeAlias(request.alias ?? request.title ?? request.parentAgent, "child");
        let pathValue = `${parent.path}/${baseAlias}`;
        let suffix = 2;
        let address = `mbx:${tree.short}/${pathValue}`;
        while (this.store.getMailboxByAddress(address) !== undefined) {
          pathValue = `${parent.path}/${baseAlias}-${suffix}`;
          address = `mbx:${tree.short}/${pathValue}`;
          suffix += 1;
        }
        const childId = randomId("mbx");
        const token = request.kind === "acp" ? randomToken() : undefined;
        this.store.insertMailbox({
          id: childId,
          treeId: tree.id,
          address,
          path: pathValue,
          alias: baseAlias,
          agent: request.parentAgent,
          title: request.title,
          state: "pending",
          tokenHash: token === undefined ? undefined : hashToken(token),
          parentMailboxId: parent.id,
          depth,
          now,
          expiresAt: now + RESERVATION_TTL_MS,
        });
        this.store.audit("delegation_reserved", childId, `parent:${parent.id}`, now);
        return {
          treeId: tree.id,
          treeShort: tree.short,
          childId,
          parentId: parent.id,
          address,
          parentAddress: parent.address,
          path: pathValue,
          token,
        };
      });
    })();

    let bridgeUrl: string | undefined;
    if (request.kind === "acp") {
      try {
        bridgeUrl = await this.ensureMcpEndpoint();
      } catch (error) {
        this.store.closeMailbox(reservation.childId, nowMs());
        throw new Error(`mailbox_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const constantBlock = [
      "opencode-mailbox is enabled for this session.",
      `Your mailbox address is ${reservation.address}.`,
      "Load the built-in `mailbox` skill before using mailbox tools.",
      "Use the `mailbox` tool for directory, send, inbox, read, ack, status, nudge, and close.",
    ].join("\n");

    return {
      reservationId: reservation.childId,
      address: reservation.address,
      parentAddress: reservation.parentAddress,
      constantBlock,
      ...(request.kind === "acp" && reservation.token !== undefined && bridgeUrl !== undefined
        ? {
            acp: {
              url: bridgeUrl,
              token: reservation.token,
              headers: [{ name: "Authorization", value: `Bearer ${reservation.token}` }],
            },
          }
        : {}),
    };
  }

  activateDelegation(target: MailboxActivateInput): MailboxRow {
    const activateNow = nowMs();
    const result = this.store.transaction(() => {
      const mailbox = this.store.getMailbox(target.reservationId);
      if (mailbox === undefined || mailbox.state === "closed") {
        return { kind: "unavailable" as const };
      }
      if (mailbox.expires_at < activateNow) {
        // Close commits before throwing outside the transaction, otherwise rollback would undo it.
        this.store.closeMailbox(mailbox.id, activateNow);
        return { kind: "unavailable" as const };
      }
      if (
        mailbox.state === "active" &&
        target.nativeSessionID !== undefined &&
        mailbox.session_id === target.nativeSessionID
      ) {
        const refreshed = this.store.touchMailbox(mailbox.id, activateNow);
        return { kind: "ok" as const, mailbox: refreshed };
      }
      const parentId = mailbox.parent_mailbox_id;
      if (target.nativeSessionID !== undefined) {
        const old = this.store.findActiveBySession(target.nativeSessionID);
        if (old !== undefined && old.id !== mailbox.id) {
          this.store.closeMailbox(old.id, activateNow);
        }
      }
      const updated = this.store.activateMailbox({
        id: target.reservationId,
        sessionId: target.nativeSessionID,
        acpTaskId: target.acpTaskID,
        acpSessionId: target.acpSessionID,
        agent: target.agent,
        title: target.title,
        now: activateNow,
      });
      if (parentId !== null) {
        this.store.addContact(parentId, updated.id, activateNow);
        const siblings = this.store
          .listActiveChildren(updated.tree_id, parentId)
          .filter((row) => row.id !== updated.id);
        for (const sibling of siblings) {
          this.store.addContact(updated.id, sibling.id, activateNow);
        }
      }
      this.store.audit("delegation_activated", updated.id, `generation:${updated.generation}`, activateNow);
      return { kind: "ok" as const, mailbox: updated };
    });
    if (result.kind === "unavailable") {
      throw new Error("mailbox_unavailable");
    }
    return result.mailbox;
  }

  releaseDelegation(reservationId: string): boolean {
    const mailbox = this.store.getMailbox(reservationId);
    if (mailbox === undefined || mailbox.state !== "pending") return false;
    this.store.closeMailbox(mailbox.id, nowMs());
    return true;
  }

  private mailboxFromSession(sessionID: string): MailboxRow {
    const mailbox = this.store.findActiveBySession(sessionID);
    if (mailbox === undefined) throw new Error("not_enrolled");
    if (mailbox.expires_at < nowMs()) {
      this.store.closeMailbox(mailbox.id, nowMs());
      throw new Error("mailbox_unavailable");
    }
    return mailbox;
  }

  executeForSession(sessionID: string, actionInput: string, rawArgs: unknown): unknown {
    this.store.cleanup(nowMs());
    const mailbox = this.mailboxFromSession(sessionID);
    return this.executeAction(mailbox, actionInput, normalizeArgs(rawArgs));
  }

  tokenState(token: string): "pending" | "active" | null {
    if (token.length === 0) return null;
    this.store.cleanup(nowMs());
    const mailbox = this.store.findByTokenHash(hashToken(token));
    if (mailbox === undefined) return null;
    if (mailbox.state === "closed") return null;
    if (mailbox.state === "pending") return "pending";
    if (mailbox.expires_at < nowMs()) {
      this.store.closeMailbox(mailbox.id, nowMs());
      return null;
    }
    return "active";
  }

  executeWithToken(token: string, actionInput: string, rawArgs: unknown): unknown {
    this.store.cleanup(nowMs());
    if (token.length === 0) throw new Error("unauthenticated");
    const mailbox = this.store.findActiveByTokenHash(hashToken(token));
    if (mailbox === undefined) throw new Error("unauthenticated");
    if (mailbox.expires_at < nowMs()) {
      this.store.closeMailbox(mailbox.id, nowMs());
      throw new Error("mailbox_unavailable");
    }
    return this.executeAction(mailbox, actionInput, normalizeArgs(rawArgs));
  }

  private executeAction(mailbox: MailboxRow, action: string, args: Record<string, unknown>): unknown {
    const now = nowMs();
    switch (action) {
      case "directory": {
        const contacts = this.store.listContacts(mailbox.id).map((contact) => ({
          address: contact.address,
          agent: contact.agent,
          title: contact.title,
          state: contact.state,
          mailbox_id: contact.mailbox_id,
        }));
        return {
          self: {
            address: mailbox.address,
            agent: mailbox.agent,
            title: mailbox.title,
            state: mailbox.state,
            tree: mailbox.tree_id,
            generation: mailbox.generation,
          },
          contacts,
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
        const body = stringArg(args, "body");
        if (body === undefined) throw new Error("missing_body");
        const kind = stringArg(args, "kind") ?? "finding";
        if (!["finding", "dependency", "question", "handoff"].includes(kind)) {
          throw new Error("invalid_kind");
        }
        const priority = stringArg(args, "priority") ?? "normal";
        if (!["normal", "high"].includes(priority)) throw new Error("invalid_priority");
        const to =
          toRaw === "parent"
            ? mailbox.parent_mailbox_id === null
              ? undefined
              : this.store.getMailbox(mailbox.parent_mailbox_id)
            : this.store.getMailboxByAddress(toRaw);
        if (to === undefined) throw new Error("recipient_unavailable");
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
        const result = this.store.transaction(() =>
          this.store.insertMessage({
            sender: mailbox,
            recipient: to,
            key,
            kind,
            body,
            priority,
            ackRequired: booleanArg(args, "ack_required"),
            replyTo,
            threadId,
            hop,
            now,
          }),
        );
        return result;
      }
      case "inbox": {
        const afterSeq = numberArg(args, "after_seq", 0);
        const limit = numberArg(args, "limit", 20);
        const result = this.store.listInbox(mailbox.id, afterSeq, limit);
        const messages = result.messages.map((row) => {
          const sender = this.store.getMailbox(row.sender_id);
          return formatMessageEnvelope(row, sender?.address ?? row.sender_id, mailbox.address);
        });
        return { messages, more: result.more, pending_count: this.store.countPending(mailbox.id) };
      }
      case "read": {
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        const message = this.store.markRead(id, mailbox.id, now);
        if (message === undefined) throw new Error("message_not_found");
        const sender = this.store.getMailbox(message.sender_id);
        return {
          message: formatMessageBody(message, sender?.address ?? message.sender_id, mailbox.address),
          pending_count: this.store.countPending(mailbox.id),
        };
      }
      case "ack": {
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        const ok = this.store.markAcked(id, mailbox.id, now);
        if (!ok) throw new Error("message_not_found");
        return { id, acked: true };
      }
      case "status": {
        const id = stringArg(args, "id");
        if (id === undefined) throw new Error("missing_id");
        const message = this.store.messageForSender(id, mailbox.id);
        if (message === undefined) throw new Error("message_not_found");
        const recipient = this.store.getMailbox(message.recipient_id);
        return {
          id: message.id,
          to: recipient?.address ?? message.recipient_id,
          seq: message.seq,
          read: message.read_at !== null,
          acked: message.acked_at !== null,
          created_at: new Date(message.created_at).toISOString(),
          expires_at: new Date(message.expires_at).toISOString(),
        };
      }
      case "nudge": {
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
        this.store.closeMailbox(mailbox.id, now);
        return { closed: true, address: mailbox.address, dropped };
      }
      default:
        throw new Error(`unknown_action:${action}`);
    }
  }

  inspect(limit = 20): unknown {
    this.store.cleanup(nowMs());
    const trees = this.store.db.prepare("SELECT * FROM trees ORDER BY updated_at DESC LIMIT ?").all(limit);
    const mailboxes = this.store.db.prepare("SELECT * FROM mailboxes ORDER BY updated_at DESC LIMIT ?").all(limit);
    const messages = this.store.db
      .prepare(
        `SELECT id, thread_id, sender_id, recipient_id, seq, kind, priority, ack_required, hop, origin,
                created_at, read_at, acked_at, expires_at FROM messages ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit);
    return { trees, mailboxes, messages };
  }
}
