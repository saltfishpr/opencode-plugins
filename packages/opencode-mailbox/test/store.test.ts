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
  MAX_GROUPS_PER_TREE,
  MAX_POSTS_PER_GROUP,
  MAX_REPLY_HOPS,
  MAX_SENDS_PER_MINUTE,
  MAX_TITLE_LENGTH,
  normalizeGroupName,
  RESERVATION_TTL_MS,
  resolveContactRelation,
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
      DROP TABLE IF EXISTS board_receipts;
      DROP TABLE IF EXISTS board_posts;
      DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS contacts;
      DROP TABLE IF EXISTS mailbox_credentials;
      DROP TABLE IF EXISTS mailbox_bindings;
      DROP TABLE IF EXISTS mailboxes;
      DROP TABLE IF EXISTS groups;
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
      "board_posts",
      "board_receipts",
      "groups",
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

  it("atomically closes mailboxes and revokes bindings/credentials without contacts table", () => {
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
    expect(resolveContactRelation(a, b, now)).toBe("child");
    expect(resolveContactRelation(b, a, now)).toBe("parent");

    expect(store.closeMailbox(b.id, now + 100, "test")).toBe(true);
    expect(store.closeMailbox(b.id, now + 200, "test")).toBe(false);
    expect(store.listActiveBindings(b.id)).toHaveLength(0);
    expect(store.findActiveCredentialByHash(hash)).toBeUndefined();
    expect(store.hasUsableCredential(b.id, now + 100)).toBe(false);
    expect(store.listReachableContacts(a.id, now + 100)).toHaveLength(0);
  });

  it("cleans up expired trees, groups, board posts, mailboxes, credentials, and messages", () => {
    const now = 10_000_000;
    const expiredTree = store.createTree({ scopeKey: "scope-exp-tree", now, ttlMs: TREE_IDLE_TTL_MS });
    const expiredGroup = store.ensureGroup({ treeId: expiredTree.id, name: "alpha", now });
    const treeChild = store.insertMailbox({
      id: "mbx_tree_child",
      treeId: expiredTree.id,
      groupId: expiredGroup.id,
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
    const treePost = store.createBoardPost({
      authorId: treeChild.id,
      groupId: expiredGroup.id,
      key: "p-tree-exp",
      kind: "decision",
      priority: "high",
      title: "Tree post",
      body: "Expires with tree",
      now,
    });

    const liveTree = store.createTree({ scopeKey: "scope-live", now: now + TREE_IDLE_TTL_MS + 1 });
    const liveGroup = store.ensureGroup({ treeId: liveTree.id, name: "beta", now });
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

    const liveB = store.insertMailbox({
      id: "mbx_live_b",
      treeId: liveTree.id,
      groupId: liveGroup.id,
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
    const sent = store.sendMessage({
      senderId: liveA.id,
      recipientId: liveB.id,
      key: "m-exp",
      kind: "finding",
      title: "Will expire",
      body: "will expire",
      priority: "normal",
      ackRequired: false,
      hop: 1,
      now,
    });
    const livePost = store.createBoardPost({
      authorId: liveB.id,
      groupId: liveGroup.id,
      key: "p-live",
      kind: "finding",
      priority: "normal",
      title: "Live post",
      body: "Expires with BODY_TTL_MS",
      now,
    });

    const cleanupAt = now + TREE_IDLE_TTL_MS + 1000;
    store.cleanup(cleanupAt);

    expect(store.getTree(expiredTree.id)?.state).toBe("closed");
    expect(store.getGroup(expiredGroup.id)).toBeUndefined();
    expect(store.getBoardPost(treePost.id)).toBeUndefined();
    expect(store.getMailbox(treeChild.id)?.state).toBe("closed");
    expect(store.findActiveCredentialByHash(treeHash)).toBeUndefined();
    expect(store.getMailbox(expiringPending.id)?.state).toBe("closed");
    expect(store.findActiveCredentialByHash(pendingHash)).toBeUndefined();
    expect(store.getBoardPost(livePost.id)).toBeDefined();

    // Message and board post expire after BODY_TTL_MS.
    store.cleanup(now + BODY_TTL_MS + 1);
    expect(store.getMessage(sent.id)).toBeUndefined();
    expect(store.getBoardPost(livePost.id)).toBeUndefined();
    const receiptCount = (store.db.prepare("SELECT COUNT(*) AS count FROM board_receipts").get() as { count: number })
      .count;
    expect(receiptCount).toBe(0);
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
      isRoot: true,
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

    const first = store.sendMessage({
      senderId: a.id,
      recipientId: b.id,
      key: "k1",
      kind: "finding",
      title: "Hello",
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
      title: "World",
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
        key: "k-no-title",
        kind: "finding",
        title: "",
        body: "no title",
        priority: "normal",
        ackRequired: false,
        hop: 1,
        now: now + 2,
      }),
    ).toThrow("missing_title");
    expect(() =>
      store.sendMessage({
        senderId: a.id,
        recipientId: b.id,
        key: "k-long-title",
        kind: "finding",
        title: "x".repeat(MAX_TITLE_LENGTH + 1),
        body: "long title",
        priority: "normal",
        ackRequired: false,
        hop: 1,
        now: now + 2,
      }),
    ).toThrow("title_too_large");

    expect(() =>
      store.sendMessage({
        senderId: a.id,
        recipientId: b.id,
        key: "k-hop",
        kind: "finding",
        title: "Too deep",
        body: "too deep",
        priority: "normal",
        ackRequired: false,
        hop: MAX_REPLY_HOPS + 1,
        now: now + 2,
      }),
    ).toThrow("thread_hop_limit");

    const group = store.ensureGroup({ treeId: tree.id, name: "g-snap", now });
    store.createBoardPost({
      authorId: a.id,
      groupId: group.id,
      key: "p-snap",
      kind: "decision",
      priority: "normal",
      title: "Snap post",
      body: "secret post body",
      now,
    });

    const snapshot = store.inspectSnapshot(10);
    expect(snapshot.credentials[0]).not.toHaveProperty("secret_hash");
    expect(snapshot.messages[0]).not.toHaveProperty("body");
    expect(snapshot.messages[0]).toHaveProperty("title", "World");
    expect(snapshot.boardPosts[0]).not.toHaveProperty("body");
    expect(snapshot.groups).toHaveLength(1);

    store.db.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").run(now - 1, b.id);
    expect(() =>
      store.sendMessage({
        senderId: a.id,
        recipientId: b.id,
        key: "k3",
        kind: "finding",
        title: "Late",
        body: "late",
        priority: "normal",
        ackRequired: false,
        hop: 1,
        now: now + 10,
      }),
    ).toThrow("recipient_unavailable");
  });

  it("enforces group name normalization, group limits, board post limits, and shared rate limits", () => {
    expect(normalizeGroupName("  API_Team / V1  ")).toBe("api-team-v1");
    expect(normalizeGroupName("   ")).toBeUndefined();
    expect(normalizeGroupName("!!!")).toBeUndefined();
    expect(normalizeGroupName("a".repeat(33))).toBeUndefined();
    expect(normalizeGroupName("a".repeat(32))).toBe("a".repeat(32));

    const now = 2_000_000;
    const tree = store.createTree({ scopeKey: "scope-limits", now });
    for (let i = 0; i < MAX_GROUPS_PER_TREE; i += 1) {
      store.ensureGroup({ treeId: tree.id, name: `g-${i}`, now });
    }
    expect(store.ensureGroup({ treeId: tree.id, name: "g-0", now }).name).toBe("g-0");
    expect(() => store.ensureGroup({ treeId: tree.id, name: "g-overflow", now })).toThrow("group_limit");

    const group = store.findGroupByName(tree.id, "g-0")!;
    const root = store.insertMailbox({
      id: "mbx_root",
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
    const member = store.insertMailbox({
      id: "mbx_member",
      treeId: tree.id,
      groupId: group.id,
      address: `mbx:${tree.short}/root/m`,
      path: "root/m",
      alias: "m",
      state: "active",
      authMode: "principal",
      parentMailboxId: root.id,
      depth: 1,
      now,
      expiresAt: now + CHILD_IDLE_TTL_MS,
    });

    // Shared per-minute rate limit across messages and board posts.
    for (let i = 0; i < MAX_SENDS_PER_MINUTE - 1; i += 1) {
      store.sendMessage({
        senderId: member.id,
        recipientId: root.id,
        key: `m-${i}`,
        kind: "finding",
        title: `Message ${i}`,
        body: "msg",
        priority: "normal",
        ackRequired: false,
        hop: 1,
        now,
      });
    }
    store.createBoardPost({
      authorId: member.id,
      groupId: group.id,
      key: "p-last-slot",
      kind: "decision",
      priority: "normal",
      title: "Last slot",
      body: "post",
      now,
    });
    expect(() =>
      store.createBoardPost({
        authorId: member.id,
        groupId: group.id,
        key: "p-rate-limited",
        kind: "decision",
        priority: "normal",
        title: "Too fast",
        body: "post",
        now,
      }),
    ).toThrow("rate_limited");

    // Board active post limit (64).
    for (let i = 1; i < MAX_POSTS_PER_GROUP; i += 1) {
      store.createBoardPost({
        authorId: member.id,
        groupId: group.id,
        key: `p-fill-${i}`,
        kind: "finding",
        priority: "normal",
        title: `Post ${i}`,
        body: "fill",
        now: now + i * 61_000,
      });
    }
    expect(() =>
      store.createBoardPost({
        authorId: member.id,
        groupId: group.id,
        key: "p-over-64",
        kind: "finding",
        priority: "normal",
        title: "Over limit",
        body: "overflow",
        now: now + MAX_POSTS_PER_GROUP * 61_000,
      }),
    ).toThrow("board_full");
  });
});
