import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BODY_TTL_MS,
  CHILD_IDLE_TTL_MS,
  hashSecret,
  MailboxStore,
  MAX_REPLY_HOPS,
  RESERVATION_TTL_MS,
  TREE_IDLE_TTL_MS,
} from "../src/store.js";

const STORE_SOURCE_PATH = fileURLToPath(new URL("../src/store.ts", import.meta.url));

describe("MailboxStore", () => {
  let dir: string;
  let dbPath: string;
  let store: MailboxStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "opencode-mailbox-store-test-"));
    dbPath = path.join(dir, "mailbox.sqlite");
    store = new MailboxStore(dbPath);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("contains no upstream or transport terminology in store.ts", () => {
    const source = readFileSync(STORE_SOURCE_PATH, "utf8");
    const forbidden =
      /\b(acp|native|pstack|mcp|bearer|http|session|session_id|acp_task_id|acp_session_id|token_hash|meta_json)\b/i;
    expect(source).not.toMatch(forbidden);
  });

  it("drops and recreates legacy schema without migration shims", () => {
    store.close();

    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      DROP TABLE IF EXISTS audit_events;
      DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS contacts;
      DROP TABLE IF EXISTS mailbox_credentials;
      DROP TABLE IF EXISTS mailbox_bindings;
      DROP TABLE IF EXISTS mailboxes;
      DROP TABLE IF EXISTS trees;
      PRAGMA user_version = 0;
      CREATE TABLE trees (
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
      CREATE TABLE mailboxes (
        id TEXT PRIMARY KEY,
        tree_id TEXT NOT NULL,
        address TEXT NOT NULL UNIQUE,
        path TEXT NOT NULL,
        alias TEXT NOT NULL,
        state TEXT NOT NULL,
        session_id TEXT,
        acp_task_id TEXT,
        acp_session_id TEXT,
        token_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      INSERT INTO trees VALUES ('old_t', 'old', 'svc', 'proj', '/repo', 'root', 1, 1, 999);
    `);
    legacy.close();

    store = new MailboxStore(dbPath);
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual([
      "audit_events",
      "contacts",
      "mailbox_bindings",
      "mailbox_credentials",
      "mailboxes",
      "messages",
      "trees",
    ]);
    expect(store.getTree("old_t")).toBeUndefined();
    const treeCols = (store.db.prepare("PRAGMA table_info(trees)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    expect(treeCols).not.toContain("meta_json");
    expect(treeCols).not.toContain("service_key");
    expect(treeCols).toContain("scope_key");
    expect(treeCols).toContain("state");
  });

  it("enforces single active tree per scope_key and allows recreation after close", () => {
    const now = 1_000_000;
    const first = store.createTree({ scopeKey: "scope-a", now });
    expect(() => store.createTree({ scopeKey: "scope-a", now })).toThrow(/UNIQUE constraint/i);

    expect(store.closeTree(first.id, now + 100)).toBe(true);
    expect(store.findActiveTree("scope-a", now + 100)).toBeUndefined();

    const second = store.createTree({ scopeKey: "scope-a", now: now + 200 });
    expect(second.id).not.toBe(first.id);
    expect(store.findActiveTree("scope-a", now + 200)?.id).toBe(second.id);
  });

  it("enforces unique active auth bindings while allowing non-auth ref bindings", () => {
    const now = 1_000_000;
    const tree = store.createTree({ scopeKey: "scope-bind", now });
    const m1 = store.insertMailbox({
      id: "mbx_1",
      treeId: tree.id,
      address: `mbx:${tree.short}/a`,
      path: "a",
      alias: "a",
      state: "active",
      authMode: "principal",
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    const m2 = store.insertMailbox({
      id: "mbx_2",
      treeId: tree.id,
      address: `mbx:${tree.short}/b`,
      path: "b",
      alias: "b",
      state: "active",
      authMode: "principal",
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });

    const authPrincipal = { namespace: "opencode.owner", subject: "owner-1" };
    store.attachBinding({ mailboxId: m1.id, principal: authPrincipal, role: "auth", now });
    expect(store.attachBinding({ mailboxId: m1.id, principal: authPrincipal, role: "auth", now }).mailbox_id).toBe(
      m1.id,
    );
    expect(() => store.attachBinding({ mailboxId: m2.id, principal: authPrincipal, role: "auth", now })).toThrow(
      /UNIQUE constraint/i,
    );

    const refPrincipal = { namespace: "ext.task", subject: "task-1" };
    store.attachBinding({ mailboxId: m1.id, principal: refPrincipal, role: "ref", now });
    store.attachBinding({ mailboxId: m2.id, principal: refPrincipal, role: "ref", now });
    expect(store.findActiveMailboxByAuthBinding(refPrincipal, now)).toBeUndefined();
    expect(store.findActiveMailboxesByRef(refPrincipal, now).map((m) => m.id)).toEqual([m1.id, m2.id]);

    store.closeMailbox(m1.id, now + 10, "done");
    expect(store.findActiveMailboxByAuthBinding(authPrincipal, now + 10)).toBeUndefined();
    store.attachBinding({ mailboxId: m2.id, principal: authPrincipal, role: "auth", now: now + 20 });
    expect(store.findActiveMailboxByAuthBinding(authPrincipal, now + 20)?.id).toBe(m2.id);
  });

  it("atomically closes mailboxes, revokes bindings/credentials, and removes bidirectional contacts", () => {
    const now = 1_000_000;
    const tree = store.createTree({ scopeKey: "scope-close", now });
    const a = store.insertMailbox({
      id: "mbx_a",
      treeId: tree.id,
      address: `mbx:${tree.short}/root`,
      path: "root",
      alias: "root",
      state: "active",
      authMode: "principal",
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    const b = store.insertMailbox({
      id: "mbx_b",
      treeId: tree.id,
      address: `mbx:${tree.short}/root/child`,
      path: "root/child",
      alias: "child",
      state: "active",
      authMode: "credential",
      parentMailboxId: a.id,
      depth: 1,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });

    const hash = hashSecret("secret-1");
    store.attachBinding({ mailboxId: b.id, principal: { namespace: "ext.task", subject: "t1" }, role: "ref", now });
    store.issueCredential({ mailboxId: b.id, secretHash: hash, now, expiresAt: now + CHILD_IDLE_TTL_MS });
    store.addContact(a.id, b.id, now);
    expect(store.areContacts(a.id, b.id)).toBe(true);
    expect(store.areContacts(b.id, a.id)).toBe(true);

    expect(store.closeMailbox(b.id, now + 100, "test")).toBe(true);
    expect(store.closeMailbox(b.id, now + 200, "test")).toBe(false);
    expect(store.listActiveBindings(b.id)).toHaveLength(0);
    expect(store.findActiveCredentialByHash(hash)).toBeUndefined();
    expect(store.hasUsableCredential(b.id, now + 100)).toBe(false);
    const contactCount = (store.db.prepare("SELECT COUNT(*) AS count FROM contacts").get() as { count: number }).count;
    expect(contactCount).toBe(0);
  });

  it("cleans up expired trees, pending/active mailboxes, credentials, reverse contacts, and messages", () => {
    const now = 10_000_000;
    const expiredTree = store.createTree({ scopeKey: "scope-exp-tree", now, ttlMs: TREE_IDLE_TTL_MS });
    const treeChild = store.insertMailbox({
      id: "mbx_tree_child",
      treeId: expiredTree.id,
      address: `mbx:${expiredTree.short}/root`,
      path: "root",
      alias: "root",
      state: "active",
      authMode: "credential",
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    const treeHash = hashSecret("tree-secret");
    store.issueCredential({
      mailboxId: treeChild.id,
      secretHash: treeHash,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });

    const liveTree = store.createTree({ scopeKey: "scope-live", now: now + TREE_IDLE_TTL_MS + 1 });
    const liveA = store.insertMailbox({
      id: "mbx_live_a",
      treeId: liveTree.id,
      address: `mbx:${liveTree.short}/root`,
      path: "root",
      alias: "root",
      state: "active",
      authMode: "principal",
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    const expiringPending = store.insertMailbox({
      id: "mbx_pending_exp",
      treeId: liveTree.id,
      address: `mbx:${liveTree.short}/root/p`,
      path: "root/p",
      alias: "p",
      state: "pending",
      authMode: "credential",
      parentMailboxId: liveA.id,
      depth: 1,
      now,
      expiresAt: now + RESERVATION_TTL_MS,
    });
    const pendingHash = hashSecret("pending-secret");
    store.issueCredential({
      mailboxId: expiringPending.id,
      secretHash: pendingHash,
      now,
      expiresAt: now + RESERVATION_TTL_MS,
    });
    store.addContact(liveA.id, expiringPending.id, now);

    const liveB = store.insertMailbox({
      id: "mbx_live_b",
      treeId: liveTree.id,
      address: `mbx:${liveTree.short}/root/b`,
      path: "root/b",
      alias: "b",
      state: "active",
      authMode: "principal",
      parentMailboxId: liveA.id,
      depth: 1,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    store.addContact(liveA.id, liveB.id, now);
    const sent = store.sendMessage({
      senderId: liveA.id,
      recipientId: liveB.id,
      key: "m-exp",
      kind: "finding",
      body: "will expire",
      priority: "normal",
      ackRequired: false,
      hop: 1,
      now,
    });

    const cleanupAt = now + TREE_IDLE_TTL_MS + 1000;
    store.cleanup(cleanupAt);

    expect(store.getTree(expiredTree.id)?.state).toBe("closed");
    expect(store.getMailbox(treeChild.id)?.state).toBe("closed");
    expect(store.findActiveCredentialByHash(treeHash)).toBeUndefined();
    expect(store.getMailbox(expiringPending.id)?.state).toBe("closed");
    expect(store.findActiveCredentialByHash(pendingHash)).toBeUndefined();
    const strayContacts = (
      store.db
        .prepare("SELECT COUNT(*) AS count FROM contacts WHERE contact_id = ? OR mailbox_id = ?")
        .get(expiringPending.id, expiringPending.id) as { count: number }
    ).count;
    expect(strayContacts).toBe(0);

    // Message expires after BODY_TTL_MS.
    store.cleanup(now + BODY_TTL_MS + 1);
    expect(store.getMessage(sent.id)).toBeUndefined();
  });

  it("re-reads sender/recipient state inside sendMessage and strips secrets in inspectSnapshot", () => {
    const now = 1_000_000;
    const tree = store.createTree({ scopeKey: "scope-send", now });
    const a = store.insertMailbox({
      id: "mbx_sa",
      treeId: tree.id,
      address: `mbx:${tree.short}/a`,
      path: "a",
      alias: "a",
      state: "active",
      authMode: "principal",
      depth: 0,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    const b = store.insertMailbox({
      id: "mbx_sb",
      treeId: tree.id,
      address: `mbx:${tree.short}/b`,
      path: "b",
      alias: "b",
      state: "active",
      authMode: "credential",
      parentMailboxId: a.id,
      depth: 1,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    store.issueCredential({
      mailboxId: b.id,
      secretHash: hashSecret("top-secret"),
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });
    store.addContact(a.id, b.id, now);

    const first = store.sendMessage({
      senderId: a.id,
      recipientId: b.id,
      key: "k1",
      kind: "finding",
      body: "hello",
      priority: "normal",
      ackRequired: false,
      hop: 1,
      now,
    });
    const second = store.sendMessage({
      senderId: a.id,
      recipientId: b.id,
      key: "k2",
      kind: "finding",
      body: "world",
      priority: "normal",
      ackRequired: false,
      hop: 1,
      now: now + 1,
    });
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);

    expect(() =>
      store.sendMessage({
        senderId: a.id,
        recipientId: b.id,
        key: "k-hop",
        kind: "finding",
        body: "too deep",
        priority: "normal",
        ackRequired: false,
        hop: MAX_REPLY_HOPS + 1,
        now: now + 2,
      }),
    ).toThrow("thread_hop_limit");

    const snapshot = store.inspectSnapshot(10);
    expect(snapshot.credentials[0]).not.toHaveProperty("secret_hash");
    expect(snapshot.messages[0]).not.toHaveProperty("body");

    store.db.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").run(now - 1, b.id);
    expect(() =>
      store.sendMessage({
        senderId: a.id,
        recipientId: b.id,
        key: "k3",
        kind: "finding",
        body: "late",
        priority: "normal",
        ackRequired: false,
        hop: 1,
        now: now + 10,
      }),
    ).toThrow("recipient_unavailable");
  });
});
