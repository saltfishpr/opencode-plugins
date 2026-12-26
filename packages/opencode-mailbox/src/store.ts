import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_PENDING_PER_MAILBOX = 256;
export const MAX_MAILBOXES_PER_TREE = 16;
export const MAX_DEPTH = 3;
export const MAX_SENDS_PER_MINUTE = 12;
export const MAX_SENDS_PER_TREE_DAY = 256;
export const MAX_REPLY_HOPS = 6;
export const RESERVATION_TTL_MS = 10 * 60 * 1000;
export const CHILD_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TREE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const BODY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type MailboxState = "pending" | "active" | "closed";

export interface TreeRow {
  readonly id: string;
  readonly short: string;
  readonly service_key: string;
  readonly project_id: string;
  readonly directory: string;
  readonly root_session_id: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly expires_at: number;
}

export interface MailboxRow {
  readonly id: string;
  readonly tree_id: string;
  readonly address: string;
  readonly path: string;
  readonly alias: string;
  readonly agent: string | null;
  readonly title: string | null;
  readonly state: MailboxState;
  readonly session_id: string | null;
  readonly acp_task_id: string | null;
  readonly acp_session_id: string | null;
  readonly generation: number;
  readonly token_hash: string | null;
  readonly parent_mailbox_id: string | null;
  readonly depth: number;
  readonly next_seq: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly closed_at: number | null;
  readonly expires_at: number;
}

export interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly sender_id: string;
  readonly recipient_id: string;
  readonly seq: number;
  readonly key: string;
  readonly kind: string;
  readonly body: string;
  readonly priority: string;
  readonly ack_required: number;
  readonly reply_to: string | null;
  readonly hop: number;
  readonly origin: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly read_at: number | null;
  readonly acked_at: number | null;
}

export interface ContactRow {
  readonly address: string;
  readonly mailbox_id: string;
  readonly agent: string | null;
  readonly title: string | null;
  readonly state: MailboxState;
}

export interface SendInput {
  readonly sender: MailboxRow;
  readonly recipient: MailboxRow;
  readonly key: string;
  readonly kind: string;
  readonly body: string;
  readonly priority: string;
  readonly ackRequired: boolean;
  readonly replyTo?: string;
  readonly threadId?: string;
  readonly hop: number;
  readonly now: number;
}

export interface SendResult {
  readonly id: string;
  readonly seq: number;
  readonly thread_id: string;
  readonly status: "queued";
  readonly duplicate: boolean;
}

export interface StoreLimits {
  readonly maxBodyBytes: number;
  readonly maxPendingPerMailbox: number;
  readonly maxMailboxesPerTree: number;
  readonly maxDepth: number;
  readonly maxSendsPerMinute: number;
  readonly maxSendsPerTreeDay: number;
  readonly maxReplyHops: number;
}

export const DEFAULT_LIMITS: StoreLimits = {
  maxBodyBytes: MAX_BODY_BYTES,
  maxPendingPerMailbox: MAX_PENDING_PER_MAILBOX,
  maxMailboxesPerTree: MAX_MAILBOXES_PER_TREE,
  maxDepth: MAX_DEPTH,
  maxSendsPerMinute: MAX_SENDS_PER_MINUTE,
  maxSendsPerTreeDay: MAX_SENDS_PER_TREE_DAY,
  maxReplyHops: MAX_REPLY_HOPS,
};

export function randomId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sanitizeAlias(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : fallback;
}

function asMailbox(row: unknown): MailboxRow | undefined {
  return row as MailboxRow | undefined;
}

function asTree(row: unknown): TreeRow | undefined {
  return row as TreeRow | undefined;
}

function asMessage(row: unknown): MessageRow | undefined {
  return row as MessageRow | undefined;
}

export class MailboxStore {
  readonly db: DatabaseSync;
  private inTx = false;

  constructor(readonly dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trees (
        id TEXT PRIMARY KEY,
        short TEXT NOT NULL UNIQUE,
        service_key TEXT NOT NULL,
        project_id TEXT NOT NULL,
        directory TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mailboxes (
        id TEXT PRIMARY KEY,
        tree_id TEXT NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
        address TEXT NOT NULL UNIQUE,
        path TEXT NOT NULL,
        alias TEXT NOT NULL,
        agent TEXT,
        title TEXT,
        state TEXT NOT NULL,
        session_id TEXT,
        acp_task_id TEXT,
        acp_session_id TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        token_hash TEXT,
        parent_mailbox_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        next_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mailboxes_session ON mailboxes(session_id, state);
      CREATE INDEX IF NOT EXISTS idx_mailboxes_token ON mailboxes(token_hash, state);
      CREATE INDEX IF NOT EXISTS idx_mailboxes_tree ON mailboxes(tree_id, state);
      CREATE TABLE IF NOT EXISTS contacts (
        mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (mailbox_id, contact_id)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        sender_id TEXT NOT NULL REFERENCES mailboxes(id),
        recipient_id TEXT NOT NULL REFERENCES mailboxes(id),
        seq INTEGER NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        priority TEXT NOT NULL,
        ack_required INTEGER NOT NULL,
        reply_to TEXT,
        hop INTEGER NOT NULL,
        origin TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        read_at INTEGER,
        acked_at INTEGER,
        UNIQUE(sender_id, key),
        UNIQUE(recipient_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id, acked_at, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_tree_time ON messages(created_at);
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        mailbox_id TEXT,
        detail TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.inTx = true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Keep the original error.
      }
      throw error;
    } finally {
      this.inTx = false;
    }
  }

  audit(kind: string, mailboxId: string | null, detail: string | null, now = Date.now()): void {
    this.db
      .prepare("INSERT INTO audit_events (at, kind, mailbox_id, detail) VALUES (?, ?, ?, ?)")
      .run(now, kind, mailboxId, detail);
  }

  createTree(input: {
    readonly serviceKey: string;
    readonly projectId: string;
    readonly directory: string;
    readonly rootSessionId: string;
    readonly now: number;
  }): TreeRow {
    const id = randomId("tree");
    const short = randomBytes(3).toString("hex");
    this.db
      .prepare(
        `INSERT INTO trees (id, short, service_key, project_id, directory, root_session_id, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        short,
        input.serviceKey,
        input.projectId,
        input.directory,
        input.rootSessionId,
        input.now,
        input.now,
        input.now + TREE_IDLE_TTL_MS,
      );
    const tree = this.getTree(id);
    if (tree === undefined) throw new Error("Could not create mailbox tree.");
    return tree;
  }

  getTree(id: string): TreeRow | undefined {
    return asTree(this.db.prepare("SELECT * FROM trees WHERE id = ?").get(id));
  }

  findTree(serviceKey: string, projectId: string, directory: string, rootSessionId: string): TreeRow | undefined {
    return asTree(
      this.db
        .prepare(
          `SELECT * FROM trees WHERE service_key = ? AND project_id = ? AND directory = ? AND root_session_id = ?`,
        )
        .get(serviceKey, projectId, directory, rootSessionId),
    );
  }

  touchTree(id: string, now: number): void {
    this.db
      .prepare("UPDATE trees SET updated_at = ?, expires_at = ? WHERE id = ?")
      .run(now, now + TREE_IDLE_TTL_MS, id);
  }

  getMailbox(id: string): MailboxRow | undefined {
    return asMailbox(this.db.prepare("SELECT * FROM mailboxes WHERE id = ?").get(id));
  }

  getMailboxByAddress(address: string): MailboxRow | undefined {
    return asMailbox(this.db.prepare("SELECT * FROM mailboxes WHERE address = ?").get(address));
  }

  findActiveBySession(sessionId: string): MailboxRow | undefined {
    return asMailbox(
      this.db
        .prepare("SELECT * FROM mailboxes WHERE session_id = ? AND state = 'active' ORDER BY created_at DESC LIMIT 1")
        .get(sessionId),
    );
  }

  findActiveByTokenHash(tokenHash: string): MailboxRow | undefined {
    return asMailbox(
      this.db.prepare("SELECT * FROM mailboxes WHERE token_hash = ? AND state = 'active' LIMIT 1").get(tokenHash),
    );
  }

  findByTokenHash(tokenHash: string): MailboxRow | undefined {
    return asMailbox(this.db.prepare("SELECT * FROM mailboxes WHERE token_hash = ? LIMIT 1").get(tokenHash));
  }

  listMailboxesForTree(treeId: string): MailboxRow[] {
    return this.db
      .prepare("SELECT * FROM mailboxes WHERE tree_id = ? ORDER BY created_at ASC")
      .all(treeId)
      .map((row) => row as unknown as MailboxRow);
  }

  listActiveChildren(treeId: string, parentId: string | null): MailboxRow[] {
    return this.db
      .prepare(
        "SELECT * FROM mailboxes WHERE tree_id = ? AND state = 'active' AND parent_mailbox_id IS ? ORDER BY created_at ASC",
      )
      .all(treeId, parentId) as unknown as MailboxRow[];
  }

  insertMailbox(input: {
    readonly id: string;
    readonly treeId: string;
    readonly address: string;
    readonly path: string;
    readonly alias: string;
    readonly agent?: string;
    readonly title?: string;
    readonly state: MailboxState;
    readonly sessionId?: string;
    readonly acpTaskId?: string;
    readonly acpSessionId?: string;
    readonly tokenHash?: string;
    readonly parentMailboxId?: string;
    readonly depth: number;
    readonly now: number;
    readonly expiresAt: number;
  }): MailboxRow {
    this.db
      .prepare(
        `INSERT INTO mailboxes (
          id, tree_id, address, path, alias, agent, title, state, session_id, acp_task_id, acp_session_id,
          generation, token_hash, parent_mailbox_id, depth, next_seq, created_at, updated_at, closed_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, NULL, ?)`,
      )
      .run(
        input.id,
        input.treeId,
        input.address,
        input.path,
        input.alias,
        input.agent ?? null,
        input.title ?? null,
        input.state,
        input.sessionId ?? null,
        input.acpTaskId ?? null,
        input.acpSessionId ?? null,
        input.tokenHash ?? null,
        input.parentMailboxId ?? null,
        input.depth,
        input.now,
        input.now,
        input.expiresAt,
      );
    const row = this.getMailbox(input.id);
    if (row === undefined) throw new Error("Could not create mailbox.");
    return row;
  }

  activateMailbox(input: {
    readonly id: string;
    readonly sessionId?: string;
    readonly acpTaskId?: string;
    readonly acpSessionId?: string;
    readonly agent?: string;
    readonly title?: string;
    readonly tokenHash?: string;
    readonly now: number;
  }): MailboxRow {
    const existing = this.getMailbox(input.id);
    if (existing === undefined) throw new Error("Mailbox reservation not found.");
    if (existing.state === "closed") throw new Error("Mailbox reservation is already closed.");
    this.db
      .prepare(
        `UPDATE mailboxes
         SET state = 'active', session_id = ?, acp_task_id = ?, acp_session_id = ?,
             agent = COALESCE(?, agent), title = COALESCE(?, title),
             token_hash = COALESCE(?, token_hash), generation = generation + 1,
             updated_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(
        input.sessionId ?? existing.session_id,
        input.acpTaskId ?? existing.acp_task_id,
        input.acpSessionId ?? existing.acp_session_id,
        input.agent ?? null,
        input.title ?? null,
        input.tokenHash ?? null,
        input.now,
        input.now + CHILD_IDLE_TTL_MS,
        input.id,
      );
    const updated = this.getMailbox(input.id);
    if (updated === undefined) throw new Error("Could not activate mailbox.");
    return updated;
  }

  touchMailbox(id: string, now: number): MailboxRow {
    this.db
      .prepare("UPDATE mailboxes SET updated_at = ?, expires_at = ? WHERE id = ?")
      .run(now, now + CHILD_IDLE_TTL_MS, id);
    const updated = this.getMailbox(id);
    if (updated === undefined) throw new Error("Mailbox not found.");
    return updated;
  }

  closeMailbox(id: string, now: number): void {
    this.db
      .prepare("UPDATE mailboxes SET state = 'closed', token_hash = NULL, closed_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
    this.audit("mailbox_closed", id, null, now);
  }

  addContact(a: string, b: string, now: number): void {
    if (a === b) return;
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO contacts (mailbox_id, contact_id, created_at) VALUES (?, ?, ?)",
    );
    insert.run(a, b, now);
    insert.run(b, a, now);
  }

  areContacts(a: string, b: string): boolean {
    return (
      this.db.prepare("SELECT 1 AS ok FROM contacts WHERE mailbox_id = ? AND contact_id = ?").get(a, b) !== undefined
    );
  }

  listContacts(mailboxId: string): ContactRow[] {
    return this.db
      .prepare(
        `SELECT m.id AS mailbox_id, m.address, m.agent, m.title, m.state
         FROM contacts c JOIN mailboxes m ON m.id = c.contact_id
         WHERE c.mailbox_id = ? AND m.state = 'active'
         ORDER BY m.address ASC`,
      )
      .all(mailboxId) as unknown as ContactRow[];
  }

  countTreeMailboxes(treeId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM mailboxes WHERE tree_id = ? AND state != 'closed'")
      .get(treeId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countPending(recipientId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE recipient_id = ? AND acked_at IS NULL")
      .get(recipientId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countSenderSince(senderId: string, since: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE sender_id = ? AND created_at >= ?")
      .get(senderId, since) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countTreeSince(treeId: string, since: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM messages m JOIN mailboxes b ON b.id = m.sender_id
         WHERE b.tree_id = ? AND m.created_at >= ?`,
      )
      .get(treeId, since) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  findByKey(senderId: string, key: string): MessageRow | undefined {
    return asMessage(this.db.prepare("SELECT * FROM messages WHERE sender_id = ? AND key = ?").get(senderId, key));
  }

  getMessage(id: string): MessageRow | undefined {
    return asMessage(this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id));
  }

  insertMessage(input: SendInput): SendResult {
    const existing = this.findByKey(input.sender.id, input.key);
    if (existing !== undefined) {
      const same =
        existing.recipient_id === input.recipient.id &&
        existing.kind === input.kind &&
        existing.body === input.body &&
        existing.priority === input.priority &&
        existing.ack_required === (input.ackRequired ? 1 : 0);
      if (!same) {
        throw new Error("idempotency_conflict");
      }
      return {
        id: existing.id,
        seq: existing.seq,
        thread_id: existing.thread_id,
        status: "queued",
        duplicate: true,
      };
    }

    const bytes = Buffer.byteLength(input.body, "utf8");
    if (bytes === 0 || bytes > MAX_BODY_BYTES) {
      throw new Error(bytes === 0 ? "empty_body" : "message_too_large");
    }
    if (input.recipient.id === input.sender.id) {
      throw new Error("self_send_not_allowed");
    }
    if (input.recipient.state !== "active") {
      throw new Error("recipient_unavailable");
    }
    if (input.sender.state !== "active") {
      throw new Error("mailbox_unavailable");
    }
    if (input.sender.tree_id !== input.recipient.tree_id) {
      throw new Error("recipient_unavailable");
    }
    if (!this.areContacts(input.sender.id, input.recipient.id)) {
      throw new Error("recipient_unavailable");
    }
    if (this.countPending(input.recipient.id) >= MAX_PENDING_PER_MAILBOX) {
      throw new Error("inbox_full");
    }
    if (input.hop > MAX_REPLY_HOPS) {
      throw new Error("thread_hop_limit");
    }
    if (this.countSenderSince(input.sender.id, input.now - 60_000) >= MAX_SENDS_PER_MINUTE) {
      throw new Error("rate_limited");
    }
    if (this.countTreeSince(input.sender.tree_id, input.now - 24 * 60 * 60 * 1000) >= MAX_SENDS_PER_TREE_DAY) {
      throw new Error("tree_quota_exceeded");
    }

    const seq = input.recipient.next_seq + 1;
    const id = randomId("msg");
    const threadId = input.threadId ?? randomId("thr");
    this.db
      .prepare(
        `INSERT INTO messages (
          id, thread_id, sender_id, recipient_id, seq, key, kind, body, priority, ack_required,
          reply_to, hop, origin, created_at, expires_at, read_at, acked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'peer_mail', ?, ?, NULL, NULL)`,
      )
      .run(
        id,
        threadId,
        input.sender.id,
        input.recipient.id,
        seq,
        input.key,
        input.kind,
        input.body,
        input.priority,
        input.ackRequired ? 1 : 0,
        input.replyTo ?? null,
        input.hop,
        input.now,
        input.now + BODY_TTL_MS,
      );
    this.db
      .prepare("UPDATE mailboxes SET next_seq = ?, updated_at = ?, expires_at = ? WHERE id = ?")
      .run(seq, input.now, input.now + CHILD_IDLE_TTL_MS, input.recipient.id);
    this.touchTree(input.sender.tree_id, input.now);
    return { id, seq, thread_id: threadId, status: "queued", duplicate: false };
  }

  listInbox(
    recipientId: string,
    afterSeq: number,
    limit: number,
  ): {
    readonly messages: MessageRow[];
    readonly more: boolean;
  } {
    const boundedLimit = Math.max(1, Math.min(50, limit));
    const rows = this.db
      .prepare(
        "SELECT * FROM messages WHERE recipient_id = ? AND acked_at IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(recipientId, afterSeq, boundedLimit + 1) as unknown as MessageRow[];
    const more = rows.length > boundedLimit;
    return { messages: more ? rows.slice(0, boundedLimit) : rows, more };
  }

  markRead(id: string, recipientId: string, now: number): MessageRow | undefined {
    const message = this.getMessage(id);
    if (message === undefined || message.recipient_id !== recipientId) return undefined;
    if (message.read_at === null) {
      this.db.prepare("UPDATE messages SET read_at = ? WHERE id = ?").run(now, id);
    }
    return this.getMessage(id);
  }

  markAcked(id: string, recipientId: string, now: number): boolean {
    const message = this.getMessage(id);
    if (message === undefined || message.recipient_id !== recipientId) return false;
    if (message.acked_at === null) {
      this.db.prepare("UPDATE messages SET acked_at = ? WHERE id = ?").run(now, id);
    }
    return true;
  }

  messageForSender(id: string, senderId: string): MessageRow | undefined {
    const message = this.getMessage(id);
    if (message === undefined || message.sender_id !== senderId) return undefined;
    return message;
  }

  cleanup(now: number): void {
    this.transaction(() => {
      const stalePending = now - RESERVATION_TTL_MS;
      this.db
        .prepare(
          "UPDATE mailboxes SET state = 'closed', closed_at = ?, updated_at = ? WHERE state = 'pending' AND created_at < ?",
        )
        .run(now, now, stalePending);
      const closedBefore = now - 30 * 24 * 60 * 60 * 1000;
      this.db
        .prepare("DELETE FROM messages WHERE expires_at < ? OR (acked_at IS NOT NULL AND acked_at < ?)")
        .run(now, closedBefore);
      this.db
        .prepare(
          `UPDATE mailboxes SET state = 'closed', closed_at = ?, updated_at = ?, token_hash = NULL
           WHERE state = 'active' AND expires_at < ?`,
        )
        .run(now, now, now);
      this.db
        .prepare("DELETE FROM contacts WHERE mailbox_id NOT IN (SELECT id FROM mailboxes WHERE state != 'closed')")
        .run();
    });
  }
}
