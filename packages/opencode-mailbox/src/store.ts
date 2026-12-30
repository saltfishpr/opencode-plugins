import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MAX_GROUP_NAME_LENGTH, normalizeGroupName } from "./rpc.js";

export { MAX_GROUP_NAME_LENGTH, normalizeGroupName };

export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_PENDING_PER_MAILBOX = 256;
export const MAX_MAILBOXES_PER_TREE = 16;
export const MAX_GROUPS_PER_TREE = 8;
export const MAX_POSTS_PER_GROUP = 64;
export const MAX_TITLE_LENGTH = 120;
export const MAX_DEPTH = 3;
export const MAX_SENDS_PER_MINUTE = 12;
export const MAX_SENDS_PER_TREE_DAY = 256;
export const MAX_REPLY_HOPS = 6;
export const RESERVATION_TTL_MS = 10 * 60 * 1000;
export const CHILD_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TREE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const BODY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACKED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 6;

const EXPECTED_TABLES = [
  "trees",
  "groups",
  "mailboxes",
  "mailbox_bindings",
  "mailbox_credentials",
  "messages",
  "board_posts",
  "board_receipts",
  "audit_events",
] as const;

const EXPECTED_TREE_COLUMNS = new Set([
  "id",
  "short",
  "scope_key",
  "state",
  "created_at",
  "updated_at",
  "closed_at",
  "expires_at",
]);

const EXPECTED_GROUP_COLUMNS = new Set(["id", "tree_id", "name", "next_seq", "created_at", "updated_at"]);

const EXPECTED_MAILBOX_COLUMNS = new Set([
  "id",
  "tree_id",
  "group_id",
  "address",
  "path",
  "alias",
  "agent",
  "title",
  "state",
  "auth_mode",
  "parent_mailbox_id",
  "is_root",
  "depth",
  "generation",
  "next_seq",
  "created_at",
  "updated_at",
  "closed_at",
  "expires_at",
]);

const EXPECTED_MESSAGE_COLUMNS = new Set([
  "id",
  "thread_id",
  "sender_id",
  "recipient_id",
  "seq",
  "key",
  "title",
  "kind",
  "body",
  "priority",
  "ack_required",
  "reply_to",
  "hop",
  "origin",
  "created_at",
  "expires_at",
  "read_at",
  "acked_at",
]);

const EXPECTED_BOARD_POST_COLUMNS = new Set([
  "id",
  "tree_id",
  "group_id",
  "author_id",
  "seq",
  "key",
  "kind",
  "priority",
  "title",
  "body",
  "origin",
  "created_at",
  "expires_at",
]);

const EXPECTED_BOARD_RECEIPT_COLUMNS = new Set(["post_id", "mailbox_id", "read_at"]);

export type TreeState = "active" | "closed";
export type MailboxState = "pending" | "active" | "closed";
export type MailboxAuthMode = "principal" | "credential";
export type BindingRole = "auth" | "ref";
export type ContactRelation = "parent" | "child" | "sibling" | "group";

export interface PrincipalRef {
  readonly namespace: string;
  readonly subject: string;
}

export interface TreeRow {
  readonly id: string;
  readonly short: string;
  readonly scope_key: string;
  readonly state: TreeState;
  readonly created_at: number;
  readonly updated_at: number;
  readonly closed_at: number | null;
  readonly expires_at: number;
}

export interface GroupRow {
  readonly id: string;
  readonly tree_id: string;
  readonly name: string;
  readonly next_seq: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface MailboxRow {
  readonly id: string;
  readonly tree_id: string;
  readonly group_id: string | null;
  readonly address: string;
  readonly path: string;
  readonly alias: string;
  readonly agent: string | null;
  readonly title: string | null;
  readonly state: MailboxState;
  readonly auth_mode: MailboxAuthMode;
  readonly parent_mailbox_id: string | null;
  readonly is_root: number;
  readonly depth: number;
  readonly generation: number;
  readonly next_seq: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly closed_at: number | null;
  readonly expires_at: number;
}

export interface BindingRow {
  readonly id: string;
  readonly mailbox_id: string;
  readonly namespace: string;
  readonly subject: string;
  readonly role: BindingRole;
  readonly created_at: number;
  readonly revoked_at: number | null;
}

export interface CredentialRow {
  readonly id: string;
  readonly mailbox_id: string;
  readonly secret_hash: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly revoked_at: number | null;
}

export interface CredentialLookupResult {
  readonly credential: CredentialRow;
  readonly mailbox: MailboxRow;
}

export interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly sender_id: string;
  readonly recipient_id: string;
  readonly seq: number;
  readonly key: string;
  readonly kind: string;
  readonly title: string;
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
  readonly mailbox_id: string;
  readonly address: string;
  readonly agent: string | null;
  readonly title: string | null;
  readonly state: MailboxState;
  readonly relation: ContactRelation;
}

export interface BoardPostRow {
  readonly id: string;
  readonly tree_id: string;
  readonly group_id: string;
  readonly author_id: string;
  readonly seq: number;
  readonly key: string;
  readonly kind: string;
  readonly priority: string;
  readonly title: string;
  readonly body: string;
  readonly origin: string;
  readonly created_at: number;
  readonly expires_at: number;
}

export interface BoardPostIndexRow {
  readonly id: string;
  readonly tree_id: string;
  readonly group_id: string;
  readonly author_id: string;
  readonly seq: number;
  readonly key: string;
  readonly kind: string;
  readonly priority: string;
  readonly title: string;
  readonly origin: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly read_at: number | null;
}

export interface CreateBoardPostInput {
  readonly authorId: string;
  readonly groupId: string;
  readonly key: string;
  readonly kind: string;
  readonly priority: string;
  readonly title: string;
  readonly body: string;
  readonly now: number;
}

export interface CreateBoardPostResult {
  readonly id: string;
  readonly seq: number;
  readonly group: string;
  readonly duplicate: boolean;
}

export interface SendMessageInput {
  readonly senderId: string;
  readonly recipientId: string;
  readonly key: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly priority: string;
  readonly ackRequired: boolean;
  readonly replyTo?: string;
  readonly now: number;
}

export interface SendResult {
  readonly id: string;
  readonly seq: number;
  readonly thread_id: string;
  readonly status: "queued";
  readonly duplicate: boolean;
}

export interface InspectSnapshot {
  readonly trees: TreeRow[];
  readonly groups: GroupRow[];
  readonly mailboxes: MailboxRow[];
  readonly bindings: BindingRow[];
  readonly credentials: Array<Omit<CredentialRow, "secret_hash">>;
  readonly messages: Array<Omit<MessageRow, "body">>;
  readonly boardPosts: Array<Omit<BoardPostRow, "body">>;
}

const SCHEMA_DDL = `
  CREATE TABLE trees (
    id          TEXT PRIMARY KEY,
    short       TEXT NOT NULL UNIQUE,
    scope_key   TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'closed')),
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    closed_at   INTEGER,
    expires_at  INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX idx_trees_active_scope
    ON trees(scope_key)
    WHERE state = 'active';

  CREATE INDEX idx_trees_active_expiry
    ON trees(expires_at)
    WHERE state = 'active';

  CREATE TABLE groups (
    id          TEXT PRIMARY KEY,
    tree_id     TEXT NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    next_seq    INTEGER NOT NULL DEFAULT 0 CHECK (next_seq >= 0),
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    UNIQUE (tree_id, name)
  );

  CREATE INDEX idx_groups_tree
    ON groups(tree_id);

  CREATE TABLE mailboxes (
    id                TEXT PRIMARY KEY,
    tree_id           TEXT NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
    group_id          TEXT REFERENCES groups(id) ON DELETE SET NULL,
    address           TEXT NOT NULL UNIQUE,
    path              TEXT NOT NULL,
    alias             TEXT NOT NULL,
    agent             TEXT,
    title             TEXT,
    state             TEXT NOT NULL CHECK (state IN ('pending', 'active', 'closed')),
    auth_mode         TEXT NOT NULL CHECK (auth_mode IN ('principal', 'credential')),
    parent_mailbox_id TEXT REFERENCES mailboxes(id),
    is_root           INTEGER NOT NULL DEFAULT 0 CHECK (is_root IN (0, 1)),
    depth             INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
    generation        INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    next_seq          INTEGER NOT NULL DEFAULT 0 CHECK (next_seq >= 0),
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    closed_at         INTEGER,
    expires_at        INTEGER NOT NULL
  );

  CREATE INDEX idx_mailboxes_tree_state
    ON mailboxes(tree_id, state);

  CREATE INDEX idx_mailboxes_parent_active
    ON mailboxes(tree_id, parent_mailbox_id)
    WHERE state = 'active';

  CREATE INDEX idx_mailboxes_group_active
    ON mailboxes(tree_id, group_id)
    WHERE state = 'active' AND group_id IS NOT NULL;

  CREATE INDEX idx_mailboxes_open_expiry
    ON mailboxes(expires_at)
    WHERE state != 'closed';

  CREATE TABLE mailbox_bindings (
    id          TEXT PRIMARY KEY,
    mailbox_id  TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
    namespace   TEXT NOT NULL,
    subject     TEXT NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('auth', 'ref')),
    created_at  INTEGER NOT NULL,
    revoked_at  INTEGER
  );

  CREATE UNIQUE INDEX idx_bindings_active_auth
    ON mailbox_bindings(namespace, subject)
    WHERE role = 'auth' AND revoked_at IS NULL;

  CREATE UNIQUE INDEX idx_bindings_mailbox_unique
    ON mailbox_bindings(mailbox_id, namespace, subject, role)
    WHERE revoked_at IS NULL;

  CREATE INDEX idx_bindings_lookup_ref
    ON mailbox_bindings(namespace, subject)
    WHERE role = 'ref' AND revoked_at IS NULL;

  CREATE INDEX idx_bindings_by_mailbox
    ON mailbox_bindings(mailbox_id)
    WHERE revoked_at IS NULL;

  CREATE TABLE mailbox_credentials (
    id          TEXT PRIMARY KEY,
    mailbox_id  TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
    secret_hash TEXT NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    revoked_at  INTEGER
  );

  CREATE INDEX idx_credentials_by_mailbox
    ON mailbox_credentials(mailbox_id)
    WHERE revoked_at IS NULL;

  CREATE INDEX idx_credentials_active_expiry
    ON mailbox_credentials(expires_at)
    WHERE revoked_at IS NULL;

  CREATE TABLE messages (
    id            TEXT PRIMARY KEY,
    thread_id     TEXT NOT NULL,
    sender_id     TEXT NOT NULL REFERENCES mailboxes(id),
    recipient_id  TEXT NOT NULL REFERENCES mailboxes(id),
    seq           INTEGER NOT NULL CHECK (seq > 0),
    key           TEXT NOT NULL,
    kind          TEXT NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT NOT NULL,
    priority      TEXT NOT NULL,
    ack_required  INTEGER NOT NULL CHECK (ack_required IN (0, 1)),
    reply_to      TEXT,
    hop           INTEGER NOT NULL CHECK (hop > 0),
    origin        TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    read_at       INTEGER,
    acked_at      INTEGER,
    UNIQUE (sender_id, key),
    UNIQUE (recipient_id, seq)
  );

  CREATE INDEX idx_messages_recipient_pending
    ON messages(recipient_id, seq)
    WHERE acked_at IS NULL;

  CREATE INDEX idx_messages_sender_time
    ON messages(sender_id, created_at);

  CREATE INDEX idx_messages_created_at
    ON messages(created_at);

  CREATE INDEX idx_messages_expires_at
    ON messages(expires_at);

  CREATE TABLE board_posts (
    id          TEXT PRIMARY KEY,
    tree_id     TEXT NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
    group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    author_id   TEXT NOT NULL REFERENCES mailboxes(id),
    seq         INTEGER NOT NULL CHECK (seq > 0),
    key         TEXT NOT NULL,
    kind        TEXT NOT NULL,
    priority    TEXT NOT NULL,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    origin      TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    UNIQUE (group_id, seq),
    UNIQUE (author_id, key)
  );

  CREATE INDEX idx_board_posts_group_seq
    ON board_posts(group_id, seq);

  CREATE INDEX idx_board_posts_expires_at
    ON board_posts(expires_at);

  CREATE INDEX idx_board_posts_author_time
    ON board_posts(author_id, created_at);

  CREATE INDEX idx_board_posts_tree_time
    ON board_posts(tree_id, created_at);

  CREATE TABLE board_receipts (
    post_id     TEXT NOT NULL REFERENCES board_posts(id) ON DELETE CASCADE,
    mailbox_id  TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
    read_at     INTEGER NOT NULL,
    PRIMARY KEY (post_id, mailbox_id)
  );

  CREATE INDEX idx_board_receipts_mailbox
    ON board_receipts(mailbox_id);

  CREATE TABLE audit_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          INTEGER NOT NULL,
    kind        TEXT NOT NULL,
    mailbox_id  TEXT,
    detail      TEXT
  );

  CREATE INDEX idx_audit_events_at
    ON audit_events(at);
`;

export function randomId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function randomSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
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

export function resolveContactRelation(
  sender: MailboxRow,
  recipient: MailboxRow,
  now: number,
): ContactRelation | undefined {
  if (sender.id === recipient.id) return undefined;
  if (sender.tree_id !== recipient.tree_id) return undefined;
  if (sender.state !== "active" || sender.expires_at < now) return undefined;
  if (recipient.state !== "active" || recipient.expires_at < now) return undefined;
  if (sender.parent_mailbox_id !== null && sender.parent_mailbox_id === recipient.id) return "parent";
  if (recipient.parent_mailbox_id !== null && recipient.parent_mailbox_id === sender.id) return "child";
  if (sender.group_id !== null && sender.group_id === recipient.group_id) return "group";
  if (
    sender.group_id === null &&
    recipient.group_id === null &&
    sender.parent_mailbox_id !== null &&
    sender.parent_mailbox_id === recipient.parent_mailbox_id
  ) {
    return "sibling";
  }
  return undefined;
}

function asRow<T>(row: unknown): T | undefined {
  return row as T | undefined;
}

function asRows<T>(rows: unknown): T[] {
  return rows as T[];
}

function countOf(row: unknown): number {
  return (row as { count: number } | undefined)?.count ?? 0;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /UNIQUE constraint failed/i.test(error.message);
}

function sameColumns(actual: ReadonlySet<string>, expected: ReadonlySet<string>): boolean {
  if (actual.size !== expected.size) return false;
  for (const name of expected) {
    if (!actual.has(name)) return false;
  }
  return true;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export class MailboxStore {
  readonly db: DatabaseSync;
  private inTx = false;
  private readonly remindedSeq = new Map<string, number>();

  constructor(readonly dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.initSchema();
  }

  private listTables(): Array<{ name: string }> {
    return asRows<{ name: string }>(
      this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all(),
    );
  }

  private hasCurrentSchema(): boolean {
    const versionRow = asRow<{ user_version: number }>(this.db.prepare("PRAGMA user_version").get());
    if (versionRow?.user_version !== SCHEMA_VERSION) return false;

    const tableNames = new Set(this.listTables().map((row) => row.name));
    if (!sameColumns(tableNames, new Set(EXPECTED_TABLES))) return false;

    const columnsOf = (table: string): ReadonlySet<string> =>
      new Set(asRows<{ name: string }>(this.db.prepare(`PRAGMA table_info(${table})`).all()).map((row) => row.name));

    return (
      sameColumns(columnsOf("trees"), EXPECTED_TREE_COLUMNS) &&
      sameColumns(columnsOf("groups"), EXPECTED_GROUP_COLUMNS) &&
      sameColumns(columnsOf("mailboxes"), EXPECTED_MAILBOX_COLUMNS) &&
      sameColumns(columnsOf("messages"), EXPECTED_MESSAGE_COLUMNS) &&
      sameColumns(columnsOf("board_posts"), EXPECTED_BOARD_POST_COLUMNS) &&
      sameColumns(columnsOf("board_receipts"), EXPECTED_BOARD_RECEIPT_COLUMNS)
    );
  }

  private initSchema(): void {
    if (this.hasCurrentSchema()) return;

    // Destructive redesign: drop any existing schema and recreate cleanly without migration shims.
    const existingTables = this.listTables();
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.transaction(() => {
        for (const table of existingTables) {
          this.db.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table.name)}`);
        }
        this.db.exec(SCHEMA_DDL);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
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

  // --- Trees ---

  createTree(input: { readonly scopeKey: string; readonly now: number; readonly ttlMs?: number }): TreeRow {
    const id = randomId("tree");
    const ttlMs = input.ttlMs ?? TREE_IDLE_TTL_MS;
    const stmt = this.db.prepare(
      `INSERT INTO trees (id, short, scope_key, state, created_at, updated_at, closed_at, expires_at)
       VALUES (?, ?, ?, 'active', ?, ?, NULL, ?)`,
    );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const short = randomBytes(4).toString("hex");
      try {
        stmt.run(id, short, input.scopeKey, input.now, input.now, input.now + ttlMs);
        const tree = this.getTree(id);
        if (tree === undefined) throw new Error("Could not create mailbox tree.");
        return tree;
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        // Stop retrying if the unique conflict came from scope_key rather than short.
        if (error instanceof Error && error.message.includes("trees.scope_key")) throw error;
      }
    }
    throw new Error("Could not allocate unique tree short id.");
  }

  getTree(id: string): TreeRow | undefined {
    return asRow<TreeRow>(this.db.prepare("SELECT * FROM trees WHERE id = ?").get(id));
  }

  findActiveTree(scopeKey: string, now: number): TreeRow | undefined {
    return asRow<TreeRow>(
      this.db
        .prepare("SELECT * FROM trees WHERE scope_key = ? AND state = 'active' AND expires_at >= ? LIMIT 1")
        .get(scopeKey, now),
    );
  }

  touchTree(id: string, now: number, ttlMs = TREE_IDLE_TTL_MS): void {
    this.db
      .prepare(
        "UPDATE trees SET updated_at = MAX(updated_at, ?), expires_at = MAX(expires_at, ?) WHERE id = ? AND state = 'active'",
      )
      .run(now, now + ttlMs, id);
  }

  closeTree(id: string, now: number, reason = "tree_closed"): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare("UPDATE trees SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND state = 'active'")
        .run(now, now, id);
      const mailboxIds = this.db
        .prepare("SELECT id FROM mailboxes WHERE tree_id = ? AND state != 'closed'")
        .all(id) as Array<{ id: string }>;
      for (const row of mailboxIds) {
        this.closeMailbox(row.id, now, reason);
      }
      this.db.prepare("DELETE FROM board_posts WHERE tree_id = ?").run(id);
      this.db.prepare("DELETE FROM groups WHERE tree_id = ?").run(id);
      return result.changes > 0 || mailboxIds.length > 0;
    });
  }

  // --- Groups ---

  getGroup(id: string): GroupRow | undefined {
    return asRow<GroupRow>(this.db.prepare("SELECT * FROM groups WHERE id = ?").get(id));
  }

  findGroupByName(treeId: string, name: string): GroupRow | undefined {
    return asRow<GroupRow>(this.db.prepare("SELECT * FROM groups WHERE tree_id = ? AND name = ?").get(treeId, name));
  }

  countTreeGroups(treeId: string): number {
    return countOf(this.db.prepare("SELECT COUNT(*) AS count FROM groups WHERE tree_id = ?").get(treeId));
  }

  ensureGroup(input: { readonly treeId: string; readonly name: string; readonly now: number }): GroupRow {
    const existing = this.findGroupByName(input.treeId, input.name);
    if (existing !== undefined) return existing;
    if (this.countTreeGroups(input.treeId) >= MAX_GROUPS_PER_TREE) {
      throw new Error("group_limit");
    }
    const id = randomId("grp");
    this.db
      .prepare(
        `INSERT INTO groups (id, tree_id, name, next_seq, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
      )
      .run(id, input.treeId, input.name, input.now, input.now);
    const created = this.getGroup(id);
    if (created === undefined) throw new Error("Could not create group.");
    return created;
  }

  deleteGroupIfUnused(groupId: string): boolean {
    const hasOpenMailbox =
      this.db.prepare("SELECT 1 AS ok FROM mailboxes WHERE group_id = ? AND state != 'closed' LIMIT 1").get(groupId) !==
      undefined;
    if (hasOpenMailbox) return false;
    const hasPosts =
      this.db.prepare("SELECT 1 AS ok FROM board_posts WHERE group_id = ? LIMIT 1").get(groupId) !== undefined;
    if (hasPosts) return false;
    return this.db.prepare("DELETE FROM groups WHERE id = ?").run(groupId).changes > 0;
  }

  // --- Mailboxes ---

  getMailbox(id: string): MailboxRow | undefined {
    return asRow<MailboxRow>(this.db.prepare("SELECT * FROM mailboxes WHERE id = ?").get(id));
  }

  getMailboxByAddress(address: string): MailboxRow | undefined {
    return asRow<MailboxRow>(this.db.prepare("SELECT * FROM mailboxes WHERE address = ?").get(address));
  }

  listActiveTreeMailboxes(treeId: string, now: number): MailboxRow[] {
    return asRows<MailboxRow>(
      this.db
        .prepare(
          `SELECT * FROM mailboxes
           WHERE tree_id = ? AND state = 'active' AND expires_at >= ?
           ORDER BY address ASC`,
        )
        .all(treeId, now),
    );
  }

  countOpenTreeMailboxes(treeId: string): number {
    return countOf(
      this.db.prepare("SELECT COUNT(*) AS count FROM mailboxes WHERE tree_id = ? AND state != 'closed'").get(treeId),
    );
  }

  insertMailbox(input: {
    readonly id: string;
    readonly treeId: string;
    readonly groupId?: string;
    readonly address: string;
    readonly path: string;
    readonly alias: string;
    readonly agent?: string;
    readonly title?: string;
    readonly state: MailboxState;
    readonly authMode: MailboxAuthMode;
    readonly parentMailboxId?: string;
    readonly isRoot?: boolean;
    readonly depth: number;
    readonly now: number;
    readonly expiresAt: number;
  }): MailboxRow {
    this.db
      .prepare(
        `INSERT INTO mailboxes (
          id, tree_id, group_id, address, path, alias, agent, title, state, auth_mode,
          parent_mailbox_id, is_root, depth, generation, next_seq, created_at, updated_at, closed_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL, ?)`,
      )
      .run(
        input.id,
        input.treeId,
        input.groupId ?? null,
        input.address,
        input.path,
        input.alias,
        input.agent ?? null,
        input.title ?? null,
        input.state,
        input.authMode,
        input.parentMailboxId ?? null,
        input.isRoot === true ? 1 : 0,
        input.depth,
        input.now,
        input.now,
        input.expiresAt,
      );
    const row = this.getMailbox(input.id);
    if (row === undefined) throw new Error("Could not create mailbox.");
    return row;
  }

  transitionMailboxToActive(input: {
    readonly id: string;
    readonly agent?: string;
    readonly title?: string;
    readonly now: number;
    readonly expiresAt: number;
  }): MailboxRow {
    const result = this.db
      .prepare(
        `UPDATE mailboxes
         SET state = 'active',
             agent = COALESCE(?, agent),
             title = COALESCE(?, title),
             generation = generation + 1,
             updated_at = ?,
             expires_at = ?
         WHERE id = ? AND state = 'pending'`,
      )
      .run(input.agent ?? null, input.title ?? null, input.now, input.expiresAt, input.id);
    if (result.changes !== 1) {
      throw new Error("Mailbox is not in pending state.");
    }
    const updated = this.getMailbox(input.id);
    if (updated === undefined) throw new Error("Could not activate mailbox.");
    return updated;
  }

  touchMailbox(id: string, now: number, expiresAt: number): MailboxRow {
    this.db.prepare("UPDATE mailboxes SET updated_at = ?, expires_at = ? WHERE id = ?").run(now, expiresAt, id);
    const updated = this.getMailbox(id);
    if (updated === undefined) throw new Error("Mailbox not found.");
    return updated;
  }

  closeMailbox(id: string, now: number, reason?: string): boolean {
    return this.transaction(() => {
      const existing = asRow<{ state: MailboxState; group_id: string | null }>(
        this.db.prepare("SELECT state, group_id FROM mailboxes WHERE id = ?").get(id),
      );
      if (existing === undefined || existing.state === "closed") return false;
      const result = this.db
        .prepare(
          "UPDATE mailboxes SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND state != 'closed'",
        )
        .run(now, now, id);
      if (result.changes === 0) return false;
      this.revokeBindingsForMailbox(id, now);
      this.revokeCredentialsForMailbox(id, now);
      this.remindedSeq.delete(id);
      if (existing.state === "pending" && existing.group_id !== null) {
        this.deleteGroupIfUnused(existing.group_id);
      }
      this.audit("mailbox_closed", id, reason ?? null, now);
      return true;
    });
  }

  // --- Bindings ---

  attachBinding(input: {
    readonly mailboxId: string;
    readonly principal: PrincipalRef;
    readonly role: BindingRole;
    readonly now: number;
  }): BindingRow {
    const existing = asRow<BindingRow>(
      this.db
        .prepare(
          `SELECT * FROM mailbox_bindings
           WHERE mailbox_id = ? AND namespace = ? AND subject = ? AND role = ? AND revoked_at IS NULL
           LIMIT 1`,
        )
        .get(input.mailboxId, input.principal.namespace, input.principal.subject, input.role),
    );
    if (existing !== undefined) return existing;

    const id = randomId("bnd");
    this.db
      .prepare(
        `INSERT INTO mailbox_bindings (id, mailbox_id, namespace, subject, role, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, input.mailboxId, input.principal.namespace, input.principal.subject, input.role, input.now);
    const row = asRow<BindingRow>(this.db.prepare("SELECT * FROM mailbox_bindings WHERE id = ?").get(id));
    if (row === undefined) throw new Error("Could not create binding.");
    return row;
  }

  findActiveMailboxByAuthBinding(principal: PrincipalRef, now: number): MailboxRow | undefined {
    return asRow<MailboxRow>(
      this.db
        .prepare(
          `SELECT m.* FROM mailbox_bindings b
           JOIN mailboxes m ON m.id = b.mailbox_id
           WHERE b.namespace = ? AND b.subject = ? AND b.role = 'auth' AND b.revoked_at IS NULL
             AND m.state = 'active' AND m.expires_at >= ?
           LIMIT 1`,
        )
        .get(principal.namespace, principal.subject, now),
    );
  }

  hasActiveAuthBinding(mailboxId: string, principal: PrincipalRef): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS ok FROM mailbox_bindings
           WHERE mailbox_id = ? AND namespace = ? AND subject = ? AND role = 'auth' AND revoked_at IS NULL
           LIMIT 1`,
        )
        .get(mailboxId, principal.namespace, principal.subject) !== undefined
    );
  }

  listActiveBindings(mailboxId: string, role?: BindingRole): BindingRow[] {
    if (role !== undefined) {
      return asRows<BindingRow>(
        this.db
          .prepare("SELECT * FROM mailbox_bindings WHERE mailbox_id = ? AND role = ? AND revoked_at IS NULL")
          .all(mailboxId, role),
      );
    }
    return asRows<BindingRow>(
      this.db.prepare("SELECT * FROM mailbox_bindings WHERE mailbox_id = ? AND revoked_at IS NULL").all(mailboxId),
    );
  }

  findActiveMailboxesByRef(ref: PrincipalRef, now: number): MailboxRow[] {
    return asRows<MailboxRow>(
      this.db
        .prepare(
          `SELECT m.* FROM mailbox_bindings b
           JOIN mailboxes m ON m.id = b.mailbox_id
           WHERE b.namespace = ? AND b.subject = ? AND b.role = 'ref' AND b.revoked_at IS NULL
             AND m.state = 'active' AND m.expires_at >= ?
           ORDER BY m.created_at ASC`,
        )
        .all(ref.namespace, ref.subject, now),
    );
  }

  revokeBindingsForMailbox(mailboxId: string, now: number): void {
    this.db
      .prepare("UPDATE mailbox_bindings SET revoked_at = ? WHERE mailbox_id = ? AND revoked_at IS NULL")
      .run(now, mailboxId);
  }

  // --- Credentials ---

  issueCredential(input: {
    readonly mailboxId: string;
    readonly secretHash: string;
    readonly now: number;
    readonly expiresAt: number;
  }): CredentialRow {
    const id = randomId("crd");
    this.db
      .prepare(
        `INSERT INTO mailbox_credentials (id, mailbox_id, secret_hash, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, input.mailboxId, input.secretHash, input.now, input.expiresAt);
    const row = asRow<CredentialRow>(this.db.prepare("SELECT * FROM mailbox_credentials WHERE id = ?").get(id));
    if (row === undefined) throw new Error("Could not issue credential.");
    return row;
  }

  findActiveCredentialByHash(secretHash: string): CredentialLookupResult | undefined {
    const credential = asRow<CredentialRow>(
      this.db
        .prepare("SELECT * FROM mailbox_credentials WHERE secret_hash = ? AND revoked_at IS NULL LIMIT 1")
        .get(secretHash),
    );
    if (credential === undefined) return undefined;
    const mailbox = this.getMailbox(credential.mailbox_id);
    if (mailbox === undefined) return undefined;
    return { credential, mailbox };
  }

  hasUsableCredential(mailboxId: string, now: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS ok FROM mailbox_credentials
           WHERE mailbox_id = ? AND revoked_at IS NULL AND expires_at >= ?
           LIMIT 1`,
        )
        .get(mailboxId, now) !== undefined
    );
  }

  extendCredentialsForMailbox(mailboxId: string, expiresAt: number): void {
    this.db
      .prepare("UPDATE mailbox_credentials SET expires_at = ? WHERE mailbox_id = ? AND revoked_at IS NULL")
      .run(expiresAt, mailboxId);
  }

  revokeCredentialsForMailbox(mailboxId: string, now: number): void {
    this.db
      .prepare("UPDATE mailbox_credentials SET revoked_at = ? WHERE mailbox_id = ? AND revoked_at IS NULL")
      .run(now, mailboxId);
  }

  // --- Reachability ---

  listReachableContacts(mailboxId: string, now: number): ContactRow[] {
    const self = this.getMailbox(mailboxId);
    if (self === undefined || self.state !== "active" || self.expires_at < now) return [];
    const candidates = this.listActiveTreeMailboxes(self.tree_id, now);
    const contacts: ContactRow[] = [];
    for (const candidate of candidates) {
      const relation = resolveContactRelation(self, candidate, now);
      if (relation === undefined) continue;
      contacts.push({
        mailbox_id: candidate.id,
        address: candidate.address,
        agent: candidate.agent,
        title: candidate.title,
        state: candidate.state,
        relation,
      });
    }
    return contacts;
  }

  // --- Board Posts ---

  getBoardPost(id: string): BoardPostRow | undefined {
    return asRow<BoardPostRow>(this.db.prepare("SELECT * FROM board_posts WHERE id = ?").get(id));
  }

  findBoardPostByKey(authorId: string, key: string): BoardPostRow | undefined {
    return asRow<BoardPostRow>(
      this.db.prepare("SELECT * FROM board_posts WHERE author_id = ? AND key = ?").get(authorId, key),
    );
  }

  countActiveGroupPosts(groupId: string, now: number): number {
    return countOf(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM board_posts WHERE group_id = ? AND expires_at >= ?")
        .get(groupId, now),
    );
  }

  countUnreadPosts(groupId: string, mailboxId: string, now: number): number {
    return countOf(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM board_posts p
           LEFT JOIN board_receipts r
             ON r.post_id = p.id AND r.mailbox_id = ?
           WHERE p.group_id = ? AND p.expires_at >= ? AND r.post_id IS NULL`,
        )
        .get(mailboxId, groupId, now),
    );
  }

  createBoardPost(input: CreateBoardPostInput): CreateBoardPostResult {
    return this.transaction(() => {
      const author = this.getMailbox(input.authorId);
      if (author === undefined || author.state !== "active" || author.expires_at < input.now) {
        throw new Error("mailbox_unavailable");
      }
      const tree = this.getTree(author.tree_id);
      if (tree === undefined || tree.state !== "active" || tree.expires_at < input.now) {
        throw new Error("mailbox_unavailable");
      }
      const group = this.getGroup(input.groupId);
      if (group === undefined || group.tree_id !== author.tree_id) {
        throw new Error("group_unavailable");
      }
      const isRoot = author.is_root === 1;
      if (!isRoot && author.group_id !== group.id) {
        throw new Error("group_unavailable");
      }

      const existing = this.findBoardPostByKey(author.id, input.key);
      if (existing !== undefined) {
        if (existing.expires_at < input.now) {
          this.db.prepare("DELETE FROM board_posts WHERE id = ?").run(existing.id);
        } else {
          const same =
            existing.group_id === group.id &&
            existing.title === input.title &&
            existing.kind === input.kind &&
            existing.priority === input.priority &&
            existing.body === input.body;
          if (!same) {
            throw new Error("idempotency_conflict");
          }
          return {
            id: existing.id,
            seq: existing.seq,
            group: group.name,
            duplicate: true,
          };
        }
      }

      const titleLen = input.title.length;
      if (titleLen === 0 || titleLen > MAX_TITLE_LENGTH) {
        throw new Error(titleLen === 0 ? "missing_title" : "title_too_large");
      }
      const bodyBytes = Buffer.byteLength(input.body, "utf8");
      if (bodyBytes === 0 || bodyBytes > MAX_BODY_BYTES) {
        throw new Error(bodyBytes === 0 ? "empty_body" : "message_too_large");
      }
      if (this.countActiveGroupPosts(group.id, input.now) >= MAX_POSTS_PER_GROUP) {
        throw new Error("board_full");
      }
      if (this.countSenderSince(author.id, input.now - 60_000) >= MAX_SENDS_PER_MINUTE) {
        throw new Error("rate_limited");
      }
      if (this.countTreeSince(author.tree_id, input.now - 24 * 60 * 60 * 1000) >= MAX_SENDS_PER_TREE_DAY) {
        throw new Error("tree_quota_exceeded");
      }

      const seq = group.next_seq + 1;
      const id = randomId("post");
      this.db
        .prepare(
          `INSERT INTO board_posts (
            id, tree_id, group_id, author_id, seq, key, kind, priority, title, body, origin, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'peer_board', ?, ?)`,
        )
        .run(
          id,
          author.tree_id,
          group.id,
          author.id,
          seq,
          input.key,
          input.kind,
          input.priority,
          input.title,
          input.body,
          input.now,
          input.now + BODY_TTL_MS,
        );
      this.db
        .prepare("INSERT OR IGNORE INTO board_receipts (post_id, mailbox_id, read_at) VALUES (?, ?, ?)")
        .run(id, author.id, input.now);
      this.db.prepare("UPDATE groups SET next_seq = ?, updated_at = ? WHERE id = ?").run(seq, input.now, group.id);
      this.touchTree(author.tree_id, input.now);
      return { id, seq, group: group.name, duplicate: false };
    });
  }

  listBoardPosts(
    groupId: string,
    afterSeq: number,
    limit: number,
    mailboxId: string,
    now: number,
  ): { readonly posts: BoardPostIndexRow[]; readonly more: boolean } {
    const boundedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.trunc(limit))) : 20;
    const safeAfterSeq = Number.isFinite(afterSeq) ? afterSeq : 0;
    const rows = asRows<BoardPostIndexRow>(
      this.db
        .prepare(
          `SELECT p.id, p.tree_id, p.group_id, p.author_id, p.seq, p.key, p.kind, p.priority,
                  p.title, p.origin, p.created_at, p.expires_at,
                  r.read_at
           FROM board_posts p
           LEFT JOIN board_receipts r
             ON r.post_id = p.id AND r.mailbox_id = ?
           WHERE p.group_id = ? AND p.expires_at >= ? AND p.seq > ?
           ORDER BY p.seq ASC
           LIMIT ?`,
        )
        .all(mailboxId, groupId, now, safeAfterSeq, boundedLimit + 1),
    );
    const more = rows.length > boundedLimit;
    return { posts: more ? rows.slice(0, boundedLimit) : rows, more };
  }

  markBoardPostRead(postId: string, mailboxId: string, now: number): BoardPostRow | undefined {
    const post = this.getBoardPost(postId);
    if (post === undefined || post.expires_at < now) return undefined;
    this.db
      .prepare("INSERT OR IGNORE INTO board_receipts (post_id, mailbox_id, read_at) VALUES (?, ?, ?)")
      .run(postId, mailboxId, now);
    return post;
  }

  // --- Messages ---

  getMessage(id: string): MessageRow | undefined {
    return asRow<MessageRow>(this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id));
  }

  findByKey(senderId: string, key: string): MessageRow | undefined {
    return asRow<MessageRow>(
      this.db.prepare("SELECT * FROM messages WHERE sender_id = ? AND key = ?").get(senderId, key),
    );
  }

  countPending(recipientId: string): number {
    return countOf(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM messages WHERE recipient_id = ? AND acked_at IS NULL")
        .get(recipientId),
    );
  }

  countSenderSince(senderId: string, since: number): number {
    const messages = countOf(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM messages WHERE sender_id = ? AND created_at >= ?")
        .get(senderId, since),
    );
    const posts = countOf(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM board_posts WHERE author_id = ? AND created_at >= ?")
        .get(senderId, since),
    );
    return messages + posts;
  }

  countTreeSince(treeId: string, since: number): number {
    const messages = countOf(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM messages m JOIN mailboxes b ON b.id = m.sender_id
           WHERE b.tree_id = ? AND m.created_at >= ?`,
        )
        .get(treeId, since),
    );
    const posts = countOf(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM board_posts WHERE tree_id = ? AND created_at >= ?")
        .get(treeId, since),
    );
    return messages + posts;
  }

  sendMessage(input: SendMessageInput): SendResult {
    return this.transaction(() => {
      const sender = this.getMailbox(input.senderId);
      if (sender === undefined || sender.state !== "active" || sender.expires_at < input.now) {
        throw new Error("mailbox_unavailable");
      }
      const senderTree = this.getTree(sender.tree_id);
      if (senderTree === undefined || senderTree.state !== "active" || senderTree.expires_at < input.now) {
        throw new Error("mailbox_unavailable");
      }

      if (input.recipientId === sender.id) {
        throw new Error("self_send_not_allowed");
      }

      const recipient = this.getMailbox(input.recipientId);
      if (recipient === undefined || resolveContactRelation(sender, recipient, input.now) === undefined) {
        throw new Error("recipient_unavailable");
      }

      const existing = this.findByKey(sender.id, input.key);
      if (existing !== undefined) {
        const same =
          existing.recipient_id === input.recipientId &&
          existing.kind === input.kind &&
          existing.title === input.title &&
          existing.body === input.body &&
          existing.priority === input.priority &&
          existing.reply_to === (input.replyTo ?? null) &&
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

      let original: MessageRow | undefined;
      if (input.replyTo !== undefined) {
        original = this.getMessage(input.replyTo);
        if (
          !original ||
          original.recipient_id !== sender.id ||
          original.sender_id !== recipient.id ||
          original.expires_at < input.now
        ) {
          throw new Error("reply_target_unavailable");
        }
      }
      const hop = (original?.hop ?? 0) + 1;
      const titleLen = input.title.length;
      if (titleLen === 0 || titleLen > MAX_TITLE_LENGTH) {
        throw new Error(titleLen === 0 ? "missing_title" : "title_too_large");
      }
      const bytes = Buffer.byteLength(input.body, "utf8");
      if (bytes === 0 || bytes > MAX_BODY_BYTES) {
        throw new Error(bytes === 0 ? "empty_body" : "message_too_large");
      }
      if (this.countPending(recipient.id) >= MAX_PENDING_PER_MAILBOX) {
        throw new Error("inbox_full");
      }
      if (hop > MAX_REPLY_HOPS) {
        throw new Error("thread_hop_limit");
      }
      if (this.countSenderSince(sender.id, input.now - 60_000) >= MAX_SENDS_PER_MINUTE) {
        throw new Error("rate_limited");
      }
      if (this.countTreeSince(sender.tree_id, input.now - 24 * 60 * 60 * 1000) >= MAX_SENDS_PER_TREE_DAY) {
        throw new Error("tree_quota_exceeded");
      }

      const seq = recipient.next_seq + 1;
      const id = randomId("msg");
      const threadId = original?.thread_id ?? randomId("thr");
      this.db
        .prepare(
          `INSERT INTO messages (
            id, thread_id, sender_id, recipient_id, seq, key, kind, title, body, priority, ack_required,
            reply_to, hop, origin, created_at, expires_at, read_at, acked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'peer_mail', ?, ?, NULL, NULL)`,
        )
        .run(
          id,
          threadId,
          sender.id,
          recipient.id,
          seq,
          input.key,
          input.kind,
          input.title,
          input.body,
          input.priority,
          input.ackRequired ? 1 : 0,
          input.replyTo ?? null,
          hop,
          input.now,
          input.now + BODY_TTL_MS,
        );
      this.db
        .prepare("UPDATE mailboxes SET next_seq = ?, updated_at = ?, expires_at = ? WHERE id = ?")
        .run(seq, input.now, input.now + CHILD_IDLE_TTL_MS, recipient.id);
      this.touchTree(sender.tree_id, input.now);
      return { id, seq, thread_id: threadId, status: "queued", duplicate: false };
    });
  }

  takeUnreadSummary(principal: PrincipalRef, now: number): { count: number; high: number } | undefined {
    const mailbox = this.findActiveMailboxByAuthBinding(principal, now);
    if (!mailbox || mailbox.auth_mode !== "principal") return undefined;
    const after = this.remindedSeq.get(mailbox.id) ?? 0;
    if (mailbox.next_seq <= after) return undefined;
    const tree = this.getTree(mailbox.tree_id);
    if (!tree || tree.state !== "active" || tree.expires_at < now) return undefined;
    const summary = asRow<{ count: number; high: number }>(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE priority = 'high') AS high
         FROM messages WHERE recipient_id = ? AND seq > ? AND seq <= ?
           AND read_at IS NULL AND acked_at IS NULL AND expires_at >= ?`,
        )
        .get(mailbox.id, after, mailbox.next_seq, now),
    );
    this.remindedSeq.set(mailbox.id, mailbox.next_seq);
    return summary?.count ? summary : undefined;
  }

  listInbox(
    recipientId: string,
    afterSeq: number,
    limit: number,
  ): { readonly messages: MessageRow[]; readonly more: boolean } {
    const boundedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.trunc(limit))) : 20;
    const safeAfterSeq = Number.isFinite(afterSeq) ? afterSeq : 0;
    const rows = asRows<MessageRow>(
      this.db
        .prepare(
          "SELECT * FROM messages WHERE recipient_id = ? AND acked_at IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?",
        )
        .all(recipientId, safeAfterSeq, boundedLimit + 1),
    );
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

  // --- Cleanup & Diagnostics ---

  cleanup(now: number): void {
    this.transaction(() => {
      const expiredTrees = asRows<{ id: string }>(
        this.db.prepare("SELECT id FROM trees WHERE state = 'active' AND expires_at < ?").all(now),
      );
      for (const tree of expiredTrees) {
        this.closeTree(tree.id, now, "tree_expired");
      }

      const expiredMailboxes = asRows<{ id: string }>(
        this.db.prepare("SELECT id FROM mailboxes WHERE state != 'closed' AND expires_at < ?").all(now),
      );
      for (const mailbox of expiredMailboxes) {
        this.closeMailbox(mailbox.id, now, "expired");
      }

      this.db
        .prepare(
          `UPDATE mailbox_bindings SET revoked_at = ?
           WHERE revoked_at IS NULL AND mailbox_id IN (SELECT id FROM mailboxes WHERE state = 'closed')`,
        )
        .run(now);

      this.db
        .prepare(
          `UPDATE mailbox_credentials SET revoked_at = ?
           WHERE revoked_at IS NULL
             AND (expires_at < ? OR mailbox_id IN (SELECT id FROM mailboxes WHERE state = 'closed'))`,
        )
        .run(now, now);

      this.db.prepare("DELETE FROM board_posts WHERE expires_at < ?").run(now);
      this.db.prepare("DELETE FROM board_posts WHERE tree_id IN (SELECT id FROM trees WHERE state = 'closed')").run();
      this.db.prepare("DELETE FROM groups WHERE tree_id IN (SELECT id FROM trees WHERE state = 'closed')").run();

      const ackedBefore = now - ACKED_RETENTION_MS;
      this.db
        .prepare("DELETE FROM messages WHERE expires_at < ? OR (acked_at IS NOT NULL AND acked_at < ?)")
        .run(now, ackedBefore);
    });
  }

  inspectSnapshot(limit = 20): InspectSnapshot {
    const trees = asRows<TreeRow>(this.db.prepare("SELECT * FROM trees ORDER BY updated_at DESC LIMIT ?").all(limit));
    const groups = asRows<GroupRow>(
      this.db.prepare("SELECT * FROM groups ORDER BY updated_at DESC LIMIT ?").all(limit),
    );
    const mailboxes = asRows<MailboxRow>(
      this.db.prepare("SELECT * FROM mailboxes ORDER BY updated_at DESC LIMIT ?").all(limit),
    );
    const bindings = asRows<BindingRow>(
      this.db.prepare("SELECT * FROM mailbox_bindings ORDER BY created_at DESC LIMIT ?").all(limit),
    );
    const credentials = asRows<Omit<CredentialRow, "secret_hash">>(
      this.db
        .prepare(
          "SELECT id, mailbox_id, created_at, expires_at, revoked_at FROM mailbox_credentials ORDER BY created_at DESC LIMIT ?",
        )
        .all(limit),
    );
    const messages = asRows<Omit<MessageRow, "body">>(
      this.db
        .prepare(
          `SELECT id, thread_id, sender_id, recipient_id, seq, key, kind, title, priority, ack_required, reply_to, hop,
                  origin, created_at, expires_at, read_at, acked_at
           FROM messages ORDER BY created_at DESC LIMIT ?`,
        )
        .all(limit),
    );
    const boardPosts = asRows<Omit<BoardPostRow, "body">>(
      this.db
        .prepare(
          `SELECT id, tree_id, group_id, author_id, seq, key, kind, priority, title, origin, created_at, expires_at
           FROM board_posts ORDER BY created_at DESC LIMIT ?`,
        )
        .all(limit),
    );
    return { trees, groups, mailboxes, bindings, credentials, messages, boardPosts };
  }
}
