import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailboxDomainError } from "../src/errors.js";
import mailboxPlugin from "../src/index.js";
import { MailboxRpc } from "../src/rpc.js";
import { sessionOwnerKey } from "../src/scope.js";
import { MailboxService } from "../src/service.js";
import { BODY_TTL_MS, CHILD_IDLE_TTL_MS, MAX_GROUPS_PER_TREE } from "../src/store.js";

interface FakeSession {
  readonly id: string;
  readonly parentID?: string;
  readonly projectID: string;
  readonly location: { readonly directory: string };
}

function fakeContext(sessions: Map<string, FakeSession>, directory = "/repo", projectID = "proj_1"): Plugin.Context {
  return {
    location: { project: { id: projectID }, directory },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (session === undefined) throw new Error(`missing session ${sessionID}`);
        return session;
      },
    },
  } as unknown as Plugin.Context;
}

function bearerToken(header: readonly { readonly name: string; readonly value: string }[]): string {
  const auth = header.find((h) => h.name.toLowerCase() === "authorization")?.value ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

describe("opencode-mailbox service and RPC", () => {
  let dir: string;
  let service: MailboxService;
  let sessions: Map<string, FakeSession>;
  let ctx: Plugin.Context;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "opencode-mailbox-test-"));
    service = new MailboxService(dir, { cleanupIntervalMs: 0 });
    sessions = new Map([
      ["parent-1", { id: "parent-1", projectID: "proj_1", location: { directory: "/repo" } }],
      ["parent-2", { id: "parent-2", projectID: "proj_1", location: { directory: "/repo" } }],
    ]);
    ctx = fakeContext(sessions);
  });

  afterEach(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("binds replies to the original sender and includes the original message in retries", async () => {
    const child = await service.reserveSession({ parentSessionID: "parent-1", parentAgent: "general" }, ctx);
    const sibling = await service.reserveSession({ parentSessionID: "parent-1", parentAgent: "general" }, ctx);
    service.activateSession({ mailboxId: child.mailboxId, sessionID: "child", agent: "general" });
    service.activateSession({ mailboxId: sibling.mailboxId, sessionID: "sibling", agent: "general" });
    const question = (key: string) =>
      service.executeForHostSession("parent-1", "send", {
        key,
        to: child.address,
        title: key,
        body: "Ready?",
      }) as { id: string; thread_id: string };
    const first = question("one");
    const second = question("two");
    const reply = (reply_to?: string, to = "parent") =>
      service.executeForHostSession("child", "send", {
        key: `answer-${to}`,
        to,
        title: "Ready",
        body: "Yes",
        reply_to,
      });
    expect(() => reply(first.id, sibling.address)).toThrow("reply_target_unavailable");
    expect(reply(first.id)).toMatchObject({ thread_id: first.thread_id, duplicate: false });
    expect(reply(first.id)).toMatchObject({ duplicate: true });
    expect(() => reply(second.id)).toThrow("idempotency_conflict");
    expect(() => reply()).toThrow("idempotency_conflict");
    expect(service.takeReminder("parent-1")).toContain("new direct messages: 1");
    expect(service.takeReminder("parent-1")).toBeUndefined();
    service.store.db.prepare("UPDATE messages SET expires_at = 0 WHERE id = ?").run(first.id);
    service.store.cleanup(Date.now());
    expect(service.store.getMessage(first.id)).toBeUndefined();
    expect(reply(first.id)).toMatchObject({ thread_id: first.thread_id, duplicate: true });
    expect(() => reply(second.id)).toThrow("idempotency_conflict");
    expect(service.takeReminder("parent-1")).toBeUndefined();
  });

  it("finds a new high-priority reply beyond a full page of pending mail", async () => {
    const input = { parentSessionID: "parent-1", parentAgent: "general" };
    for (const sessionID of ["a", "b"]) {
      const child = await service.reserveSession(input, ctx);
      service.activateSession({ mailboxId: child.mailboxId, sessionID, agent: "general" });
      for (let i = 0; i < 10; i++) {
        service.executeForHostSession(sessionID, "send", { to: "parent", key: String(i), title: "Old", body: "Old" });
      }
      if (sessionID === "b") {
        service.takeReminder("parent-1");
        const question = service.executeForHostSession("parent-1", "send", {
          to: child.address,
          key: "ask",
          title: "Ready?",
          body: "Ready?",
        }) as { id: string };
        service.executeForHostSession(sessionID, "send", {
          to: "parent",
          key: "reply",
          title: "Yes",
          body: "Yes",
          priority: "high",
          reply_to: question.id,
        });
      }
    }
    expect(service.takeReminder("parent-1")).toContain("new direct messages: 1 (high priority: 1)");
    const page = service.executeForHostSession("parent-1", "inbox", {}) as {
      more: boolean;
      messages: { seq: number }[];
    };
    expect(page.more).toBe(true);
    expect(page.messages).toHaveLength(20);
    expect(service.executeForHostSession("parent-1", "inbox", { after_seq: page.messages.at(-1)?.seq })).toMatchObject({
      more: false,
      messages: [{ seq: 21, priority: "high", reply_to: expect.any(String) }],
    });
  });

  it("summarizes only new unread direct mail without disclosing peer text or marking it read", async () => {
    const child = await service.reserveSession(
      { parentSessionID: "parent-1", parentAgent: "general", group: "api" },
      ctx,
    );
    service.activateSession({ mailboxId: child.mailboxId, sessionID: "child", agent: "general" });
    const send = (key: string, priority = "normal") =>
      service.executeForHostSession("parent-1", "send", {
        key,
        to: child.address,
        title: "private title",
        body: "private body",
        priority,
      }) as { id: string };
    service.executeForHostSession("parent-1", "post", { group: "api", key: "post", title: "Board", body: "Post" });
    expect(service.takeReminder("child")).toBeUndefined();
    const first = send("one");
    send("two", "high");
    expect(service.takeReminder("fork")).toBeUndefined();
    const reminder = service.takeReminder("child");
    expect(reminder).toContain("new direct messages: 2 (high priority: 1)");
    expect(reminder).not.toContain("private");
    expect(service.store.getMessage(first.id)).toMatchObject({ read_at: null, acked_at: null });
    send("one");
    expect(service.takeReminder("child")).toBeUndefined();
    service.executeForHostSession("child", "read", { id: send("three").id });
    send("four");
    expect(service.takeReminder("child")).toContain("new direct messages: 1");
    send("five");
    service.executeForHostSession("child", "close", {});
    expect(service.takeReminder("child")).toBeUndefined();
  });

  it("reserves, activates, exchanges mail, and isolates trees via host session channel", async () => {
    sessions.set("child-1", {
      id: "child-1",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    const grant = await service.reserveSession(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        alias: "schema",
        title: "Schema",
      },
      ctx,
    );
    expect(grant.state).toBe("pending");
    expect(grant.reused).toBe(false);
    expect(grant.group).toBeNull();
    // Pending child must not inherit parentAgent.
    expect(service.store.getMailbox(grant.mailboxId)?.agent).toBeNull();

    const activated = service.activateSession({
      mailboxId: grant.mailboxId,
      sessionID: "child-1",
      agent: "general",
      title: "Schema",
    });
    expect(activated.mailboxId).toBe(grant.mailboxId);
    expect(activated.generation).toBe(1);

    const sibling = await service.reserveSession(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        alias: "client",
      },
      ctx,
    );
    sessions.set("child-2", {
      id: "child-2",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    service.activateSession({
      mailboxId: sibling.mailboxId,
      sessionID: "child-2",
      agent: "general",
    });

    const sent = service.executeForOwner(sessionOwnerKey("child-1"), "send", {
      to: "parent",
      key: "k-1",
      title: "Schema nullable",
      body: "schema field is nullable",
      kind: "finding",
    }) as { id: string; seq: number; status: string; board_unread_count?: number };
    expect(sent.status).toBe("queued");
    expect(sent.seq).toBe(1);
    expect(sent.board_unread_count).toBeUndefined();

    const childDir = service.executeForHostSession("child-1", "directory", {}) as {
      self: { group: string | null };
      board: unknown;
      contacts: Array<{ address: string; relation: string }>;
    };
    expect(childDir.self.group).toBeNull();
    expect(childDir.board).toBeNull();
    expect(childDir.contacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ address: grant.parentAddress, relation: "parent" }),
        expect.objectContaining({ address: sibling.address, relation: "sibling" }),
      ]),
    );

    const duplicate = service.executeForHostSession("child-1", "send", {
      to: "parent",
      key: "k-1",
      title: "Schema nullable",
      body: "schema field is nullable",
      kind: "finding",
    }) as { duplicate: boolean };
    expect(duplicate.duplicate).toBe(true);
    expect(() =>
      service.executeForHostSession("child-1", "send", {
        to: "parent",
        key: "k-1",
        title: "Schema nullable",
        body: "changed",
        kind: "finding",
      }),
    ).toThrow("idempotency_conflict");
    expect(() =>
      service.executeForHostSession("child-1", "send", {
        to: "parent",
        key: "k-1",
        title: "Schema nullable changed",
        body: "schema field is nullable",
        kind: "finding",
      }),
    ).toThrow("idempotency_conflict");
    expect(() =>
      service.executeForHostSession("child-1", "send", {
        to: "parent",
        key: "k-no-title",
        body: "missing title",
      }),
    ).toThrow("missing_title");
    expect(() =>
      service.executeForHostSession("child-1", "send", {
        to: "parent",
        key: "k-long-title",
        title: "x".repeat(121),
        body: "title too long",
      }),
    ).toThrow("title_too_large");

    const inbox = service.executeForHostSession("parent-1", "inbox", {}) as {
      messages: Array<{ id: string; title: string }>;
      board_unread_count?: number;
    };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.id).toBe(sent.id);
    expect(inbox.messages[0]?.title).toBe("Schema nullable");
    expect(inbox.board_unread_count).toBeUndefined();
    const read = service.executeForHostSession("parent-1", "read", { id: sent.id }) as {
      message: { title: string; body: string; origin: string; body_trust: string };
    };
    expect(read.message.title).toBe("Schema nullable");
    expect(read.message.body).toBe("schema field is nullable");
    expect(read.message.origin).toBe("peer_mail");
    expect(read.message.body_trust).toBe("untrusted_peer_text");
    service.executeForHostSession("parent-1", "ack", { id: sent.id });
    const status = service.executeForHostSession("child-1", "status", { id: sent.id }) as {
      title: string;
      acked: boolean;
    };
    expect(status.title).toBe("Schema nullable");
    expect(status.acked).toBe(true);

    const siblingSent = service.executeForHostSession("child-1", "send", {
      to: sibling.address,
      key: "k-2",
      title: "Client types",
      body: "please check client types",
    }) as { status: string };
    expect(siblingSent.status).toBe("queued");

    const otherGrant = await service.reserveSession(
      {
        parentSessionID: "parent-2",
        parentAgent: "poteto",
        alias: "other",
      },
      ctx,
    );
    sessions.set("child-other", {
      id: "child-other",
      parentID: "parent-2",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    service.activateSession({
      mailboxId: otherGrant.mailboxId,
      sessionID: "child-other",
      agent: "general",
    });
    expect(() =>
      service.executeForHostSession("child-other", "send", {
        to: grant.address,
        key: "k-cross",
        title: "Cross tree",
        body: "cross tree",
      }),
    ).toThrow("recipient_unavailable");

    service.executeForHostSession("child-1", "close", {});
    expect(() =>
      service.executeForHostSession("parent-1", "send", {
        to: grant.address,
        key: "k-closed",
        title: "Closed",
        body: "closed",
      }),
    ).toThrow("recipient_unavailable");
  });

  it("serves external MCP channel with handshake gating, origin/size guards, idempotent activation, and revocation", async () => {
    const grant = await service.reserveMcp(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        alias: "acp-one",
        title: "ACP One",
        externalRefs: [{ namespace: "acp.task", id: "acp_task_1" }],
      },
      ctx,
    );
    expect(grant.state).toBe("pending");
    expect(grant.mcp.type).toBe("http");
    expect(grant.mcp.name).toBe("opencode-mailbox");
    expect(grant).not.toHaveProperty("token");
    expect(grant.constantBlock).not.toContain("Load the built-in `mailbox` skill");

    const token = bearerToken(grant.mcp.headers);
    expect(token.length).toBeGreaterThan(0);

    const rpc = async (
      method: string,
      params?: unknown,
      authToken = token,
      extraHeaders: Record<string, string> = {},
    ) => {
      const response = await fetch(grant.mcp.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${authToken}`,
          ...extraHeaders,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as any) : undefined };
    };

    // Pending stage allows handshake/list and rejects tools/call with mailbox_not_ready.
    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.body.result.serverInfo.name).toBe("opencode-mailbox");
    const list = await rpc("tools/list");
    expect(list.body.result.tools[0].name).toBe("mailbox");
    expect(list.body.result.tools[0].inputSchema.properties.action.enum).toEqual(
      expect.arrayContaining(["post", "board"]),
    );
    expect(list.body.result.tools[0].inputSchema.properties.kind.enum).toContain("decision");
    const notReady = await rpc("tools/call", { name: "mailbox", arguments: { action: "directory" } });
    expect(notReady.body.result.isError).toBe(true);
    expect(JSON.parse(notReady.body.result.content[0].text).error).toBe("mailbox_not_ready");
    const notReadyBoard = await rpc("tools/call", { name: "mailbox", arguments: { action: "board" } });
    expect(notReadyBoard.body.result.isError).toBe(true);
    expect(JSON.parse(notReadyBoard.body.result.content[0].text).error).toBe("mailbox_not_ready");

    // Cross-origin request is rejected with 403.
    const cors = await rpc("ping", undefined, token, { origin: "https://example.com" });
    expect(cors.status).toBe(403);

    // Multi-byte UTF-8 body exceeding 128 KiB bytes is rejected with 413 even when UTF-16 length < 131072.
    const multibyte = "你".repeat(50_000); // 50,000 chars, 150,000 UTF-8 bytes
    const tooBig = await fetch(grant.mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: multibyte } }),
    });
    expect(tooBig.status).toBe(413);

    // Activate and verify tools/call works.
    const activated1 = service.activateMcp({
      mailboxId: grant.mailboxId,
      agent: "gemini",
      title: "ACP One",
      externalRefs: [
        { namespace: "acp.task", id: "acp_task_1" },
        { namespace: "acp.session", id: "acp_session_1" },
      ],
    });
    expect(activated1.generation).toBe(1);

    // Repeat activation is idempotent: preserves generation, refreshes TTL, and merges refs.
    const beforeRefresh = Date.now() - 60_000;
    service.store.db
      .prepare("UPDATE mailboxes SET updated_at = ?, expires_at = ? WHERE id = ?")
      .run(beforeRefresh, Date.now() + 60_000, grant.mailboxId);
    const activated2 = service.activateMcp({
      mailboxId: grant.mailboxId,
      externalRefs: [{ namespace: "acp.session", id: "acp_session_2" }],
    });
    expect(activated2.generation).toBe(1);
    const afterRefresh = service.store.getMailbox(grant.mailboxId)!;
    expect(afterRefresh.updated_at).toBeGreaterThan(beforeRefresh);
    const refs = service.store.listActiveBindings(grant.mailboxId, "ref");
    expect(refs.map((r) => `${r.namespace}:${r.subject}`).sort()).toEqual([
      "acp.session:acp_session_1",
      "acp.session:acp_session_2",
      "acp.task:acp_task_1",
    ]);

    const directory = await rpc("tools/call", { name: "mailbox", arguments: { action: "directory" } });
    expect(directory.body.result.isError).toBe(false);
    const sent = await rpc("tools/call", {
      name: "mailbox",
      arguments: {
        action: "send",
        to: "parent",
        key: "acp-k1",
        title: "From ACP",
        body: "from acp",
        kind: "finding",
      },
    });
    expect(sent.body.result.isError).toBe(false);
    expect(JSON.parse(sent.body.result.content[0].text).status).toBe("queued");

    const inbox = service.executeForHostSession("parent-1", "inbox", {}) as { messages: unknown[] };
    expect(inbox.messages).toHaveLength(1);

    // Unauthenticated / bad token return 401.
    const unauthenticated = await fetch(grant.mcp.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthenticated.status).toBe(401);
    const badToken = await rpc("tools/list", undefined, "wrong-token");
    expect(badToken.status).toBe(401);

    // Self-closing immediately revokes credentials -> 401.
    const closed = await rpc("tools/call", { name: "mailbox", arguments: { action: "close" } });
    expect(closed.body.result.isError).toBe(false);
    const afterClose = await rpc("tools/list");
    expect(afterClose.status).toBe(401);
  });

  it("enforces channel isolation, binding conflicts, parent active check, and externalRef prefix", async () => {
    sessions.set("child-1", {
      id: "child-1",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    sessions.set("child-2", {
      id: "child-2",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });

    const sessionRes = await service.reserveSession({ parentSessionID: "parent-1", alias: "s1" }, ctx);
    const mcpRes = await service.reserveMcp({ parentSessionID: "parent-1", alias: "m1" }, ctx);

    expect(() => service.activateSession({ mailboxId: mcpRes.mailboxId, sessionID: "child-1" })).toThrow(
      expect.objectContaining({ code: "auth_mode_mismatch" }),
    );
    expect(() => service.activateMcp({ mailboxId: sessionRes.mailboxId })).toThrow(
      expect.objectContaining({ code: "auth_mode_mismatch" }),
    );

    // Reject reserved prefix in both Zod RPC schema and service.
    expect(() =>
      MailboxRpc.methods.reserveMcp.input.parse({
        parentSessionID: "parent-1",
        externalRefs: [{ namespace: "opencode.session", id: "evil" }],
      }),
    ).toThrow();
    await expect(
      service.reserveMcp(
        {
          parentSessionID: "parent-1",
          externalRefs: [{ namespace: "opencode.session", id: "evil" }],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: "invalid_external_ref" });

    // Binding conflict: cannot hijack an active session mailbox with a different sessionID.
    service.activateSession({ mailboxId: sessionRes.mailboxId, sessionID: "child-1" });
    expect(() => service.activateSession({ mailboxId: sessionRes.mailboxId, sessionID: "child-2" })).toThrow(
      expect.objectContaining({ code: "binding_conflict" }),
    );

    // Parent closed between reserve and activate -> parent_unavailable.
    service.executeForHostSession("parent-1", "close", {});
    expect(() => service.activateMcp({ mailboxId: mcpRes.mailboxId })).toThrow(
      expect.objectContaining({ code: "parent_unavailable" }),
    );

    // releaseMailbox closes pending only.
    expect(service.releaseMailbox(mcpRes.mailboxId)).toBe(true);
    expect(service.releaseMailbox(mcpRes.mailboxId)).toBe(false);
    expect(service.releaseMailbox(sessionRes.mailboxId)).toBe(false);
  });

  it("closes pending mailbox and revokes credential if MCP endpoint fails to start", async () => {
    const spy = vi.spyOn(service, "ensureMcpEndpoint").mockRejectedValueOnce(new Error("port busy"));
    let error: unknown;
    try {
      await service.reserveMcp({ parentSessionID: "parent-1", alias: "fail-mcp" }, ctx);
    } catch (err) {
      error = err;
    } finally {
      spy.mockRestore();
    }
    expect(error).toBeInstanceOf(MailboxDomainError);
    expect((error as MailboxDomainError).code).toBe("mcp_endpoint_unavailable");

    const snapshot = service.inspect(10);
    const pending = snapshot.mailboxes.filter((m) => m.alias === "fail-mcp");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.state).toBe("closed");
    const creds = snapshot.credentials.filter((c) => c.mailbox_id === pending[0]?.id);
    expect(creds).toHaveLength(1);
    expect(creds[0]?.revoked_at).not.toBeNull();
  });

  it("reuses active native mailbox on resume without closing it or losing contacts and unread mail", async () => {
    sessions.set("child-1", {
      id: "child-1",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    sessions.set("child-2", {
      id: "child-2",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });

    const grant = await service.reserveSession(
      { parentSessionID: "parent-1", parentAgent: "poteto", alias: "worker" },
      ctx,
    );
    const activated = service.activateSession({
      mailboxId: grant.mailboxId,
      sessionID: "child-1",
      agent: "general",
      title: "Worker",
    });

    const sibling = await service.reserveSession(
      { parentSessionID: "parent-1", parentAgent: "poteto", alias: "peer" },
      ctx,
    );
    service.activateSession({ mailboxId: sibling.mailboxId, sessionID: "child-2", agent: "general" });

    const sent = service.executeForHostSession("child-2", "send", {
      to: grant.address,
      key: "peer-1",
      title: "Unread before resume",
      body: "unread before resume",
      kind: "finding",
    }) as { id: string };

    const beforeReuseUpdatedAt = Date.now() - 60_000;
    const beforeReuseExpiresAt = Date.now() + 60_000;
    service.store.db
      .prepare("UPDATE mailboxes SET updated_at = ?, expires_at = ? WHERE id = ?")
      .run(beforeReuseUpdatedAt, beforeReuseExpiresAt, grant.mailboxId);

    const reused = await service.reserveSession(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        resumeSessionID: "child-1",
        alias: "worker-renamed",
      },
      ctx,
    );
    expect(reused.reused).toBe(true);
    expect(reused.state).toBe("active");
    expect(reused.mailboxId).toBe(grant.mailboxId);
    expect(reused.address).toBe(grant.address);
    expect(reused.parentAddress).toBe(grant.parentAddress);
    expect(reused.constantBlock).toBe(grant.constantBlock);

    const afterReuse = service.store.getMailbox(grant.mailboxId)!;
    expect(afterReuse.updated_at).toBeGreaterThan(beforeReuseUpdatedAt);
    expect(afterReuse.expires_at - afterReuse.updated_at).toBe(CHILD_IDLE_TTL_MS);
    expect(afterReuse.generation).toBe(activated.generation);

    const reactivated = service.activateSession({
      mailboxId: reused.mailboxId,
      sessionID: "child-1",
      agent: "general",
    });
    expect(reactivated.mailboxId).toBe(activated.mailboxId);
    expect(reactivated.generation).toBe(activated.generation);

    expect(service.releaseMailbox(reused.mailboxId)).toBe(false);
    expect(service.store.getMailbox(grant.mailboxId)?.state).toBe("active");

    const directory = service.executeForHostSession("child-1", "directory", {}) as {
      contacts: Array<{ address: string }>;
    };
    expect(directory.contacts.map((contact) => contact.address)).toEqual(
      expect.arrayContaining([grant.parentAddress, sibling.address]),
    );

    const inbox = service.executeForHostSession("child-1", "inbox", {}) as {
      messages: Array<{ id: string; title: string }>;
    };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.id).toBe(sent.id);
    expect(inbox.messages[0]?.title).toBe("Unread before resume");
    const read = service.executeForHostSession("child-1", "read", { id: sent.id }) as {
      message: { title: string; body: string };
    };
    expect(read.message.title).toBe("Unread before resume");
    expect(read.message.body).toBe("unread before resume");
  });

  it("allocates a new mailbox on resume when closed, expired, or parent is closed", async () => {
    sessions.set("child-none", {
      id: "child-none",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });

    const first = await service.reserveSession(
      { parentSessionID: "parent-1", resumeSessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(first.reused).toBe(false);
    expect(first.state).toBe("pending");
    service.activateSession({ mailboxId: first.mailboxId, sessionID: "child-none", agent: "general" });

    service.executeForHostSession("child-none", "close", {});
    const afterClose = await service.reserveSession(
      { parentSessionID: "parent-1", resumeSessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(afterClose.mailboxId).not.toBe(first.mailboxId);
    service.activateSession({ mailboxId: afterClose.mailboxId, sessionID: "child-none", agent: "general" });

    service.store.db
      .prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1_000, afterClose.mailboxId);
    const afterExpiry = await service.reserveSession(
      { parentSessionID: "parent-1", resumeSessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(afterExpiry.mailboxId).not.toBe(afterClose.mailboxId);
    expect(service.store.getMailbox(afterClose.mailboxId)?.state).toBe("closed");

    service.activateSession({ mailboxId: afterExpiry.mailboxId, sessionID: "child-none", agent: "general" });
    service.executeForHostSession("parent-1", "close", {});
    const afterParentClose = await service.reserveSession(
      { parentSessionID: "parent-1", resumeSessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(afterParentClose.reused).toBe(false);
    expect(afterParentClose.mailboxId).not.toBe(afterExpiry.mailboxId);
    service.activateSession({ mailboxId: afterParentClose.mailboxId, sessionID: "child-none", agent: "general" });
    expect(service.store.getMailbox(afterExpiry.mailboxId)?.state).toBe("closed");
    expect(service.store.getMailbox(afterParentClose.mailboxId)?.state).toBe("active");
  });

  it("enforces group reachability, root-only group assignment, resume mismatch, and group boards", async () => {
    const addSession = (id: string, parentID?: string) => {
      sessions.set(id, { id, parentID, projectID: "proj_1", location: { directory: "/repo" } });
    };
    addSession("g-alpha-1", "parent-1");
    addSession("g-alpha-child", "g-alpha-1");
    addSession("g-alpha-2", "parent-1");
    addSession("g-beta-1", "parent-1");
    addSession("g-default-1", "parent-1");

    const alpha1 = await service.reserveSession(
      { parentSessionID: "parent-1", alias: "alpha-1", group: "  Alpha_Team " },
      ctx,
    );
    expect(alpha1.group).toBe("alpha-team");
    expect(alpha1.constantBlock).toContain("alpha-team");
    expect(alpha1.constantBlock).toContain("post");
    expect(alpha1.constantBlock).toContain("board");
    service.activateSession({ mailboxId: alpha1.mailboxId, sessionID: "g-alpha-1", agent: "general" });

    // Subagent cannot specify group when delegating.
    await expect(
      service.reserveSession({ parentSessionID: "g-alpha-1", alias: "nested", group: "alpha-team" }, ctx),
    ).rejects.toMatchObject({ code: "group_forbidden" });

    // Invalid group name returns invalid_group.
    await expect(
      service.reserveSession({ parentSessionID: "parent-1", alias: "bad", group: "!!!" }, ctx),
    ).rejects.toMatchObject({ code: "invalid_group" });

    // Cross-branch same-group member (alpha2) and different group (beta1) and default mode (default1).
    const alpha2 = await service.reserveSession(
      { parentSessionID: "parent-1", alias: "alpha-2", group: "alpha-team" },
      ctx,
    );
    service.activateSession({ mailboxId: alpha2.mailboxId, sessionID: "g-alpha-2", agent: "general" });

    const beta1 = await service.reserveSession({ parentSessionID: "parent-1", alias: "beta-1", group: "beta" }, ctx);
    service.activateSession({ mailboxId: beta1.mailboxId, sessionID: "g-beta-1", agent: "general" });

    const default1 = await service.reserveSession({ parentSessionID: "parent-1", alias: "default-1" }, ctx);
    service.activateSession({ mailboxId: default1.mailboxId, sessionID: "g-default-1", agent: "general" });

    const alphaChild = await service.reserveSession({ parentSessionID: "g-alpha-1", alias: "sub" }, ctx);
    expect(alphaChild.group).toBeNull();
    service.activateSession({ mailboxId: alphaChild.mailboxId, sessionID: "g-alpha-child", agent: "general" });

    // Check directory relations match reachability.
    const alpha1Dir = service.executeForHostSession("g-alpha-1", "directory", {}) as {
      self: { group: string | null };
      contacts: Array<{ address: string; relation: string }>;
      board: { group: string; latest_seq: number; unread_count: number } | null;
    };
    expect(alpha1Dir.self.group).toBe("alpha-team");
    expect(alpha1Dir.board).toEqual({ group: "alpha-team", latest_seq: 0, unread_count: 0 });
    expect(alpha1Dir.contacts.map((c) => [c.address, c.relation]).sort()).toEqual(
      [
        [alpha1.parentAddress, "parent"],
        [alpha2.address, "group"],
        [alphaChild.address, "child"],
      ].sort(),
    );

    // Send matches directory: alpha1 <-> alpha2 & parent & direct child allowed; beta1 & default1 forbidden.
    expect(() =>
      service.executeForHostSession("g-alpha-1", "send", {
        to: beta1.address,
        key: "k-beta",
        title: "Nope",
        body: "nope",
      }),
    ).toThrow("recipient_unavailable");
    expect(() =>
      service.executeForHostSession("g-alpha-1", "send", {
        to: default1.address,
        key: "k-def",
        title: "Nope",
        body: "nope",
      }),
    ).toThrow("recipient_unavailable");
    expect(() =>
      service.executeForHostSession("g-default-1", "send", {
        to: alpha1.address,
        key: "k-d2a",
        title: "Nope",
        body: "nope",
      }),
    ).toThrow("recipient_unavailable");

    // Resume with matching group reuses; omitting group keeps existing group; different group fails.
    const reusedSame = await service.reserveSession(
      { parentSessionID: "parent-1", resumeSessionID: "g-alpha-1", group: "alpha-team" },
      ctx,
    );
    expect(reusedSame.reused).toBe(true);
    expect(reusedSame.group).toBe("alpha-team");
    const reusedOmitted = await service.reserveSession(
      { parentSessionID: "parent-1", resumeSessionID: "g-alpha-1" },
      ctx,
    );
    expect(reusedOmitted.reused).toBe(true);
    expect(reusedOmitted.group).toBe("alpha-team");
    await expect(
      service.reserveSession({ parentSessionID: "parent-1", resumeSessionID: "g-alpha-1", group: "beta" }, ctx),
    ).rejects.toMatchObject({ code: "group_mismatch" });
    await expect(
      service.reserveSession({ parentSessionID: "parent-1", resumeSessionID: "g-default-1", group: "beta" }, ctx),
    ).rejects.toMatchObject({ code: "group_mismatch" });

    // Default mode cannot post or read board.
    expect(() => service.executeForHostSession("g-default-1", "board", {})).toThrow("no_group");
    expect(() =>
      service.executeForHostSession("g-default-1", "post", {
        key: "p-no",
        title: "No group",
        body: "body",
      }),
    ).toThrow("no_group");
    expect(() => service.executeForHostSession("g-default-1", "board", { group: "alpha-team" })).toThrow(
      "group_unavailable",
    );

    // Post validation: rejects ack_required and reply_to.
    expect(() =>
      service.executeForHostSession("g-alpha-1", "post", {
        key: "p-ack",
        title: "Ack",
        body: "body",
        ack_required: true,
      }),
    ).toThrow("ack_required_not_supported");
    expect(() =>
      service.executeForHostSession("g-alpha-1", "post", {
        key: "p-reply",
        title: "Reply",
        body: "body",
        reply_to: "msg_1",
      }),
    ).toThrow("reply_to_not_supported");

    // Post to board, verify idempotency and conflict.
    const post1 = service.executeForHostSession("g-alpha-1", "post", {
      key: "p-1",
      title: "API Contract",
      body: "GET /v1/items returns { items }",
      kind: "decision",
      priority: "high",
    }) as { id: string; seq: number; group: string; duplicate: boolean };
    expect(post1.id).toMatch(/^post_/);
    expect(post1.seq).toBe(1);
    expect(post1.group).toBe("alpha-team");
    expect(post1.duplicate).toBe(false);

    const post1Dup = service.executeForHostSession("g-alpha-1", "post", {
      key: "p-1",
      title: "API Contract",
      body: "GET /v1/items returns { items }",
      kind: "decision",
      priority: "high",
    }) as { duplicate: boolean };
    expect(post1Dup.duplicate).toBe(true);
    expect(() =>
      service.executeForHostSession("g-alpha-1", "post", {
        key: "p-1",
        title: "API Contract Changed",
        body: "GET /v1/items returns { items }",
        kind: "decision",
        priority: "high",
      }),
    ).toThrow("idempotency_conflict");

    // Posts do not enter inbox or affect pending_count, and surface board_unread_count on inbox/send.
    const alpha2Inbox = service.executeForHostSession("g-alpha-2", "inbox", {}) as {
      messages: unknown[];
      pending_count: number;
      board_unread_count: number;
    };
    expect(alpha2Inbox.messages).toHaveLength(0);
    expect(alpha2Inbox.pending_count).toBe(0);
    expect(alpha2Inbox.board_unread_count).toBe(1);

    const alpha2Send = service.executeForHostSession("g-alpha-2", "send", {
      to: alpha1.address,
      key: "a2-to-a1",
      title: "Saw board count",
      body: "saw board count",
      kind: "decision",
    }) as { status: string; board_unread_count: number };
    expect(alpha2Send.status).toBe("queued");
    expect(alpha2Send.board_unread_count).toBe(1);

    // Board index omits body; non-member cannot access board or read post.
    const board = service.executeForHostSession("g-alpha-2", "board", {}) as {
      group: string;
      latest_seq: number;
      unread_count: number;
      posts: Array<Record<string, unknown>>;
      more: boolean;
    };
    expect(board.group).toBe("alpha-team");
    expect(board.latest_seq).toBe(1);
    expect(board.unread_count).toBe(1);
    expect(board.more).toBe(false);
    expect(board.posts[0]).not.toHaveProperty("body");
    expect(board.posts[0]?.title).toBe("API Contract");
    expect(board.posts[0]?.read).toBe(false);

    expect(() => service.executeForHostSession("g-beta-1", "board", { group: "alpha-team" })).toThrow(
      "group_unavailable",
    );
    expect(() => service.executeForHostSession("g-beta-1", "read", { id: post1.id })).toThrow("post_unavailable");
    expect(() => service.executeForHostSession("g-default-1", "read", { id: post1.id })).toThrow("post_unavailable");
    expect(() => service.executeForHostSession("g-alpha-2", "read", { id: "post_missing" })).toThrow(
      "post_unavailable",
    );

    // Read post marks it read and returns untrusted peer board metadata.
    const readPost = service.executeForHostSession("g-alpha-2", "read", { id: post1.id }) as {
      post: { body: string; origin: string; body_trust: string; read: boolean };
      board_unread_count: number;
    };
    expect(readPost.post.body).toBe("GET /v1/items returns { items }");
    expect(readPost.post.origin).toBe("peer_board");
    expect(readPost.post.body_trust).toBe("untrusted_peer_text");
    expect(readPost.post.read).toBe(true);
    expect(readPost.board_unread_count).toBe(0);

    // Root session can read/post to any group board in its tree.
    const rootBoard = service.executeForHostSession("parent-1", "board", { group: "alpha-team" }) as {
      unread_count: number;
    };
    expect(rootBoard.unread_count).toBe(1);
    const rootPost = service.executeForHostSession("parent-1", "post", {
      group: "alpha-team",
      key: "root-p1",
      title: "Root Guidance",
      body: "Keep schemas strict.",
      kind: "decision",
    }) as { seq: number };
    expect(rootPost.seq).toBe(2);

    // Historical posts stay after author closes mailbox and are readable by newly joined members.
    service.executeForHostSession("g-alpha-1", "close", {});
    addSession("g-alpha-3", "parent-1");
    const alpha3 = await service.reserveSession(
      { parentSessionID: "parent-1", alias: "alpha-3", group: "alpha-team" },
      ctx,
    );
    service.activateSession({ mailboxId: alpha3.mailboxId, sessionID: "g-alpha-3", agent: "general" });
    const alpha3Board = service.executeForHostSession("g-alpha-3", "board", { after_seq: 0, limit: 1 }) as {
      unread_count: number;
      posts: Array<{ id: string }>;
      more: boolean;
    };
    expect(alpha3Board.unread_count).toBe(2);
    expect(alpha3Board.posts).toHaveLength(1);
    expect(alpha3Board.more).toBe(true);
    const alpha3Read = service.executeForHostSession("g-alpha-3", "read", { id: post1.id }) as {
      post: { body: string };
    };
    expect(alpha3Read.post.body).toBe("GET /v1/items returns { items }");

    // Incremental pull with after_seq.
    const alpha3Inc = service.executeForHostSession("g-alpha-3", "board", { after_seq: 1 }) as {
      posts: Array<{ seq: number }>;
      more: boolean;
    };
    expect(alpha3Inc.posts.map((p) => p.seq)).toEqual([2]);
    expect(alpha3Inc.more).toBe(false);
  });

  it("blocks pseudo-root escalation, root-lookup fail-open, stale MCP batches, existence leaks, phantom groups, expired post idempotency, and float limits", async () => {
    // --- Finding 1A & 1B: non-root subagent delegating with mailbox:true must not get root board access ---
    sessions.set("alpha-1", {
      id: "alpha-1",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    sessions.set("beta-1", {
      id: "beta-1",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    sessions.set("sub-plain", {
      id: "sub-plain",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    sessions.set("sub-grandchild", {
      id: "sub-grandchild",
      parentID: "sub-plain",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });

    const alpha1 = await service.reserveSession({ parentSessionID: "parent-1", alias: "alpha-1", group: "alpha" }, ctx);
    service.activateSession({ mailboxId: alpha1.mailboxId, sessionID: "alpha-1", agent: "general" });
    const beta1 = await service.reserveSession({ parentSessionID: "parent-1", alias: "beta-1", group: "beta" }, ctx);
    service.activateSession({ mailboxId: beta1.mailboxId, sessionID: "beta-1", agent: "general" });

    const secretPost = service.executeForHostSession("alpha-1", "post", {
      key: "alpha-secret",
      title: "Alpha internal decision",
      body: "secret alpha board content",
      kind: "decision",
    }) as { id: string };

    // 1A: unenrolled non-root subagent delegates grandchild with mailbox:true (still allowed for grandchild coordination).
    const grandchild = await service.reserveSession({ parentSessionID: "sub-plain", alias: "grand" }, ctx);
    service.activateSession({ mailboxId: grandchild.mailboxId, sessionID: "sub-grandchild", agent: "general" });
    expect(service.store.getMailbox(grandchild.mailboxId)?.state).toBe("active");
    expect(() => service.executeForHostSession("sub-plain", "board", { group: "alpha" })).toThrow("group_unavailable");
    expect(() => service.executeForHostSession("sub-plain", "read", { id: secretPost.id })).toThrow("post_unavailable");
    expect(() =>
      service.executeForHostSession("sub-plain", "post", {
        group: "alpha",
        key: "forged-1",
        title: "Forged",
        body: "injected",
      }),
    ).toThrow("group_unavailable");

    // 1B: beta-1 closes its mailbox and reserves a child with mailbox:true -> still non-root.
    service.executeForHostSession("beta-1", "close", {});
    const betaChild = await service.reserveSession({ parentSessionID: "beta-1", alias: "dummy" }, ctx);
    service.releaseMailbox(betaChild.mailboxId);
    expect(() => service.executeForHostSession("beta-1", "board", { group: "alpha" })).toThrow("group_unavailable");
    expect(() => service.executeForHostSession("beta-1", "read", { id: secretPost.id })).toThrow("post_unavailable");
    expect(() =>
      service.executeForHostSession("beta-1", "post", {
        group: "alpha",
        key: "forged-2",
        title: "Forged by beta",
        body: "injected",
      }),
    ).toThrow("group_unavailable");

    // --- Finding 7: missing parent lookup fails closed with group_forbidden ---
    sessions.set("child-orphan", {
      id: "child-orphan",
      parentID: "root-missing",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    await expect(
      service.reserveSession({ parentSessionID: "child-orphan", alias: "sub", group: "secret" }, ctx),
    ).rejects.toMatchObject({ code: "group_forbidden" });
    await expect(
      service.reserveSession({ parentSessionID: "unknown-session", alias: "sub", group: "secret" }, ctx),
    ).rejects.toMatchObject({ code: "group_forbidden" });

    // --- Finding 6: send to unreachable active cross-tree/cross-group mailbox returns recipient_unavailable ---
    sessions.set("other-1", {
      id: "other-1",
      parentID: "parent-2",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    const other1 = await service.reserveSession({ parentSessionID: "parent-2", alias: "other-1" }, ctx);
    service.activateSession({ mailboxId: other1.mailboxId, sessionID: "other-1", agent: "general" });
    const beta2 = await service.reserveSession({ parentSessionID: "parent-1", alias: "beta-2", group: "beta" }, ctx);
    sessions.set("beta-2", {
      id: "beta-2",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });
    service.activateSession({ mailboxId: beta2.mailboxId, sessionID: "beta-2", agent: "general" });

    service.executeForHostSession("alpha-1", "send", {
      to: "parent",
      key: "used-key",
      title: "Legit",
      body: "hello parent",
    });
    expect(() =>
      service.executeForHostSession("alpha-1", "send", {
        to: "mbx:deadbeef/root/missing",
        key: "used-key",
        title: "Probe",
        body: "probe",
      }),
    ).toThrow("recipient_unavailable");
    expect(() =>
      service.executeForHostSession("alpha-1", "send", {
        to: other1.address,
        key: "used-key",
        title: "Probe",
        body: "probe",
      }),
    ).toThrow("recipient_unavailable");
    expect(() =>
      service.executeForHostSession("alpha-1", "send", {
        to: beta2.address,
        key: "fresh-1",
        title: "x".repeat(121),
        body: "probe",
      }),
    ).toThrow("recipient_unavailable");
    expect(() =>
      service.executeForHostSession("alpha-1", "send", {
        to: other1.address,
        key: "fresh-2",
        title: "Probe",
        body: "probe",
        reply_to: "msg_nonexistent",
      }),
    ).toThrow("recipient_unavailable");

    // --- Finding 5: non-integer limit on board and inbox does not crash SQLite ---
    const floatBoard = service.executeForHostSession("alpha-1", "board", { limit: 1.5 }) as { posts: unknown[] };
    expect(floatBoard.posts).toHaveLength(1);
    const floatInbox = service.executeForHostSession("parent-1", "inbox", { limit: 1.5 }) as { messages: unknown[] };
    expect(floatInbox.messages).toHaveLength(1);

    // --- Finding 3: expired board post does not hit idempotency and creates a fresh readable post ---
    service.store.db
      .prepare("UPDATE board_posts SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1_000, secretPost.id);
    expect(() => service.executeForHostSession("alpha-1", "read", { id: secretPost.id })).toThrow("post_unavailable");
    const repost = service.executeForHostSession("alpha-1", "post", {
      key: "alpha-secret",
      title: "Alpha internal decision",
      body: "secret alpha board content",
      kind: "decision",
    }) as { id: string; seq: number; duplicate: boolean };
    expect(repost.duplicate).toBe(false);
    expect(repost.id).not.toBe(secretPost.id);
    const reread = service.executeForHostSession("alpha-1", "read", { id: repost.id }) as { post: { body: string } };
    expect(reread.post.body).toBe("secret alpha board content");

    // --- Finding 4: failed reserveMcp and releaseMailbox do not leak empty phantom groups ---
    const emptyGroupServiceDir = mkdtempSync(path.join(tmpdir(), "opencode-mailbox-ghost-"));
    const ghostService = new MailboxService(emptyGroupServiceDir, { cleanupIntervalMs: 30_000 });
    try {
      const spy = vi.spyOn(ghostService, "ensureMcpEndpoint").mockRejectedValue(new Error("port busy"));
      try {
        for (let i = 0; i < MAX_GROUPS_PER_TREE; i += 1) {
          await expect(
            ghostService.reserveMcp({ parentSessionID: "parent-1", alias: `acp-${i}`, group: `ghost-${i}` }, ctx),
          ).rejects.toMatchObject({ code: "mcp_endpoint_unavailable" });
        }
      } finally {
        spy.mockRestore();
      }
      expect(ghostService.inspect(20).groups).toHaveLength(0);
      const real = await ghostService.reserveSession(
        { parentSessionID: "parent-1", alias: "real", group: "real-g" },
        ctx,
      );
      expect(real.group).toBe("real-g");
      // releaseMailbox on pending reservation removes the unused group.
      expect(ghostService.releaseMailbox(real.mailboxId)).toBe(true);
      expect(ghostService.inspect(20).groups).toHaveLength(0);

      // Existing group with historical post must NOT be removed when a pending reservation is released.
      const keep = await ghostService.reserveSession(
        { parentSessionID: "parent-1", alias: "keep", group: "hist-g" },
        ctx,
      );
      sessions.set("keep-1", {
        id: "keep-1",
        parentID: "parent-1",
        projectID: "proj_1",
        location: { directory: "/repo" },
      });
      ghostService.activateSession({ mailboxId: keep.mailboxId, sessionID: "keep-1", agent: "general" });
      ghostService.executeForHostSession("keep-1", "post", {
        key: "hist-1",
        title: "History",
        body: "Keep me",
      });
      ghostService.executeForHostSession("keep-1", "close", {});
      const lateJoin = await ghostService.reserveSession(
        { parentSessionID: "parent-1", alias: "late", group: "hist-g" },
        ctx,
      );
      expect(ghostService.releaseMailbox(lateJoin.mailboxId)).toBe(true);
      expect(ghostService.inspect(20).groups.map((g) => g.name)).toEqual(["hist-g"]);

      // Expired pending reservation joining a group with historical posts must also keep hist-g.
      const lateExpire = await ghostService.reserveSession(
        { parentSessionID: "parent-1", alias: "late-exp", group: "hist-g" },
        ctx,
      );
      ghostService.store.db
        .prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1_000, lateExpire.mailboxId);
      ghostService.store.cleanup(Date.now());
      expect(ghostService.inspect(20).groups.map((g) => g.name)).toEqual(["hist-g"]);
    } finally {
      await ghostService.close();
      rmSync(emptyGroupServiceDir, { recursive: true, force: true });
    }

    // Expired pending reservations across cleanup(), inspectActivationTarget(), and authenticateCredential()
    // must reclaim unused empty groups so abandoned reservations cannot exhaust the 8-group quota.
    const expiryReclaimDir = mkdtempSync(path.join(tmpdir(), "opencode-mailbox-exp-reclaim-"));
    const expiryService = new MailboxService(expiryReclaimDir, { cleanupIntervalMs: 60_000 });
    try {
      // 1) store.cleanup() reclaims all 8 expired pending groups and frees quota.
      const pendingIds: string[] = [];
      for (let i = 0; i < MAX_GROUPS_PER_TREE; i += 1) {
        const res = await expiryService.reserveSession(
          { parentSessionID: "parent-1", alias: `abandoned-${i}`, group: `abandoned-${i}` },
          ctx,
        );
        pendingIds.push(res.mailboxId);
      }
      expect(expiryService.inspect(20).groups).toHaveLength(MAX_GROUPS_PER_TREE);
      const past = Date.now() - 1_000;
      for (const id of pendingIds) {
        expiryService.store.db.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").run(past, id);
      }
      expiryService.store.cleanup(Date.now());
      expect(expiryService.inspect(20).groups).toHaveLength(0);

      // Quota is fully reclaimed: a new group can be reserved immediately.
      const real = await expiryService.reserveSession(
        { parentSessionID: "parent-1", alias: "real", group: "real-group" },
        ctx,
      );
      expect(real.group).toBe("real-group");
      expiryService.releaseMailbox(real.mailboxId);
      expect(expiryService.inspect(20).groups).toHaveLength(0);

      // 2) inspectActivationTarget() via activateSession on expired pending reclaims empty group.
      const expAct = await expiryService.reserveSession(
        { parentSessionID: "parent-1", alias: "exp-act", group: "exp-act-group" },
        ctx,
      );
      expiryService.store.db
        .prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1_000, expAct.mailboxId);
      expect(() => expiryService.activateSession({ mailboxId: expAct.mailboxId, sessionID: "exp-act-ses" })).toThrow(
        expect.objectContaining({ code: "reservation_expired" }),
      );
      expect(expiryService.inspect(20).groups).toHaveLength(0);

      // 3) authenticateCredential() on expired pending MCP reservation reclaims empty group.
      const expMcp = await expiryService.reserveMcp(
        { parentSessionID: "parent-1", alias: "exp-mcp", group: "exp-mcp-group" },
        ctx,
      );
      const expToken = bearerToken(expMcp.mcp.headers);
      expiryService.store.db
        .prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1_000, expMcp.mailboxId);
      expect(expiryService.authenticateCredential(expToken)).toEqual({ state: "unauthenticated" });
      expect(expiryService.inspect(20).groups).toHaveLength(0);
    } finally {
      await expiryService.close();
      rmSync(expiryReclaimDir, { recursive: true, force: true });
    }

    // --- Finding 8: MCP batch [close, board, read(post_)] and stale mailbox snapshot cannot read after close ---
    const mcpGrant = await service.reserveMcp({ parentSessionID: "parent-1", alias: "acp-batch", group: "alpha" }, ctx);
    service.activateMcp({ mailboxId: mcpGrant.mailboxId, agent: "gemini" });
    const mcpToken = bearerToken(mcpGrant.mcp.headers);
    const batchRes = await fetch(mcpGrant.mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mailbox", arguments: { action: "close" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mailbox", arguments: { action: "board" } } },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "mailbox", arguments: { action: "read", id: repost.id } },
        },
      ]),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as Array<{
      id: number;
      result?: { isError?: boolean };
      error?: { code: number };
    }>;
    expect(batchBody[0]?.result?.isError).toBe(false);
    expect(batchBody[1]?.error?.code).toBe(-32001);
    expect(batchBody[2]?.error?.code).toBe(-32001);
    const receiptAfterBatch = service.store.db
      .prepare("SELECT * FROM board_receipts WHERE post_id = ? AND mailbox_id = ?")
      .get(repost.id, mcpGrant.mailboxId);
    expect(receiptAfterBatch).toBeUndefined();

    // Also guard direct executeForMailbox with a stale active snapshot after close.
    const alphaSnapshot = service.store.getMailbox(alpha1.mailboxId)!;
    expect(alphaSnapshot.state).toBe("active");
    service.executeForMailbox(alphaSnapshot, "close", {});
    expect(() => service.executeForMailbox(alphaSnapshot, "board", {})).toThrow("mailbox_unavailable");
    expect(() => service.executeForMailbox(alphaSnapshot, "read", { id: repost.id })).toThrow("mailbox_unavailable");

    // Ensure BODY_TTL_MS import is exercised for clarity.
    expect(BODY_TTL_MS).toBeGreaterThan(0);
  });

  it("registers fork hook to remove inherited mailbox instruction and disposes per location", async () => {
    const previousDataDir = process.env.OPENCODE_MAILBOX_DATA_DIR;
    process.env.OPENCODE_MAILBOX_DATA_DIR = path.join(dir, "plugin-state");

    const createLocation = () => {
      const removed: Array<{ sessionID: string; key: string }> = [];
      let failNextRemove = false;
      const disposed: string[] = [];
      let forkHandler: ((event: { sessionID: string }) => Promise<void>) | undefined;

      const locationCtx = {
        location: { project: { id: "proj_1" }, directory: "/repo" },
        tool: {
          transform: async () => ({
            dispose: async () => {
              disposed.push("tool");
            },
          }),
        },
        skill: {
          transform: async () => ({
            dispose: async () => {
              disposed.push("skill");
            },
          }),
        },
        rpc: {
          register: async () => ({
            dispose: async () => {
              disposed.push("rpc");
            },
          }),
        },
        session: {
          hook: async (name: string, handler: (event: { sessionID: string }) => Promise<void>) => {
            if (name === "fork") forkHandler = handler;
            return {
              dispose: async () => {
                disposed.push(`hook:${name}`);
              },
            };
          },
          instructions: {
            entry: {
              remove: async (input: { sessionID: string; key: string }) => {
                if (failNextRemove) {
                  failNextRemove = false;
                  throw new Error("remove failed");
                }
                removed.push(input);
              },
            },
          },
        },
      } as unknown as Plugin.Context;

      return {
        ctx: locationCtx,
        removed,
        disposed,
        getForkHandler: () => forkHandler,
        setFailNextRemove: () => {
          failNextRemove = true;
        },
      };
    };

    try {
      const loc1 = createLocation();
      const loc2 = createLocation();
      const cleanup1 = await mailboxPlugin.setup(loc1.ctx);
      const cleanup2 = await mailboxPlugin.setup(loc2.ctx);

      const fork1 = loc1.getForkHandler();
      expect(fork1).toBeDefined();
      await fork1!({ sessionID: "forked-1" });
      expect(loc1.removed).toEqual([{ sessionID: "forked-1", key: "opencode-mailbox" }]);

      loc1.setFailNextRemove();
      await expect(fork1!({ sessionID: "forked-2" })).resolves.toBeUndefined();

      await cleanup1!();
      expect(loc1.disposed).toContain("tool");
      expect(loc1.disposed).toContain("skill");
      expect(loc1.disposed).toContain("rpc");
      expect(loc1.disposed).toContain("hook:fork");
      expect(loc1.disposed).toContain("hook:experimental.step");
      expect(loc2.disposed).toEqual([]);

      await cleanup1!();
      expect(loc2.disposed).toEqual([]);

      const fork2 = loc2.getForkHandler();
      await fork2!({ sessionID: "forked-3" });
      expect(loc2.removed).toEqual([{ sessionID: "forked-3", key: "opencode-mailbox" }]);

      await cleanup2!();
      expect(loc2.disposed).toContain("tool");
      expect(loc2.disposed).toContain("skill");
      expect(loc2.disposed).toContain("rpc");
      expect(loc2.disposed).toContain("hook:fork");
    } finally {
      if (previousDataDir === undefined) {
        delete process.env.OPENCODE_MAILBOX_DATA_DIR;
      } else {
        process.env.OPENCODE_MAILBOX_DATA_DIR = previousDataDir;
      }
    }
  });
});
