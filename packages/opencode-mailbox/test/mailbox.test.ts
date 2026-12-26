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
import { CHILD_IDLE_TTL_MS } from "../src/store.js";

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
      body: "schema field is nullable",
      kind: "finding",
    }) as { id: string; seq: number; status: string };
    expect(sent.status).toBe("queued");
    expect(sent.seq).toBe(1);

    const duplicate = service.executeForHostSession("child-1", "send", {
      to: "parent",
      key: "k-1",
      body: "schema field is nullable",
      kind: "finding",
    }) as { duplicate: boolean };
    expect(duplicate.duplicate).toBe(true);
    expect(() =>
      service.executeForHostSession("child-1", "send", {
        to: "parent",
        key: "k-1",
        body: "changed",
        kind: "finding",
      }),
    ).toThrow("idempotency_conflict");

    const inbox = service.executeForHostSession("parent-1", "inbox", {}) as { messages: Array<{ id: string }> };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.id).toBe(sent.id);
    const read = service.executeForHostSession("parent-1", "read", { id: sent.id }) as {
      message: { body: string; origin: string; body_trust: string };
    };
    expect(read.message.body).toBe("schema field is nullable");
    expect(read.message.origin).toBe("peer_mail");
    expect(read.message.body_trust).toBe("untrusted_peer_text");
    service.executeForHostSession("parent-1", "ack", { id: sent.id });
    const status = service.executeForHostSession("child-1", "status", { id: sent.id }) as { acked: boolean };
    expect(status.acked).toBe(true);

    const siblingSent = service.executeForHostSession("child-1", "send", {
      to: sibling.address,
      key: "k-2",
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
        body: "cross tree",
      }),
    ).toThrow("recipient_unavailable");

    service.executeForHostSession("child-1", "close", {});
    expect(() =>
      service.executeForHostSession("parent-1", "send", {
        to: grant.address,
        key: "k-closed",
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
    const notReady = await rpc("tools/call", { name: "mailbox", arguments: { action: "directory" } });
    expect(notReady.body.result.isError).toBe(true);
    expect(JSON.parse(notReady.body.result.content[0].text).error).toBe("mailbox_not_ready");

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
      arguments: { action: "send", to: "parent", key: "acp-k1", body: "from acp", kind: "finding" },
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

    const inbox = service.executeForHostSession("child-1", "inbox", {}) as { messages: Array<{ id: string }> };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.id).toBe(sent.id);
    const read = service.executeForHostSession("child-1", "read", { id: sent.id }) as { message: { body: string } };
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
