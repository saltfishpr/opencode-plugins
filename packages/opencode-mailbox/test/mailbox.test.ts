import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import mailboxPlugin from "../src/index.js";
import { MailboxRpc } from "../src/rpc.js";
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

describe("opencode-mailbox service", () => {
  let dir: string;
  let service: MailboxService;
  let sessions: Map<string, FakeSession>;
  let ctx: Plugin.Context;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "opencode-mailbox-test-"));
    service = new MailboxService(dir);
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

  it("reserves, activates, exchanges mail, and isolates trees", async () => {
    const childOne = { id: "child-1", parentID: "parent-1", projectID: "proj_1", location: { directory: "/repo" } };
    sessions.set("child-1", childOne);
    const grant = await service.reserveDelegation(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        kind: "native",
        alias: "schema",
        title: "Schema",
      },
      ctx,
    );
    service.activateDelegation({
      reservationId: grant.reservationId,
      nativeSessionID: "child-1",
      agent: "general",
      title: "Schema",
    });

    const sibling = await service.reserveDelegation(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        kind: "native",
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
    service.activateDelegation({
      reservationId: sibling.reservationId,
      nativeSessionID: "child-2",
      agent: "general",
    });

    const sent = service.executeForSession("child-1", "send", {
      to: "parent",
      key: "k-1",
      body: "schema field is nullable",
      kind: "finding",
    }) as { id: string; seq: number; status: string };
    expect(sent.status).toBe("queued");
    expect(sent.seq).toBe(1);

    const duplicate = service.executeForSession("child-1", "send", {
      to: "parent",
      key: "k-1",
      body: "schema field is nullable",
      kind: "finding",
    }) as { duplicate: boolean };
    expect(duplicate.duplicate).toBe(true);
    expect(() =>
      service.executeForSession("child-1", "send", {
        to: "parent",
        key: "k-1",
        body: "changed",
        kind: "finding",
      }),
    ).toThrow("idempotency_conflict");

    const inbox = service.executeForSession("parent-1", "inbox", {}) as { messages: Array<{ id: string }> };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.id).toBe(sent.id);
    const read = service.executeForSession("parent-1", "read", { id: sent.id }) as {
      message: { body: string; origin: string };
    };
    expect(read.message.body).toBe("schema field is nullable");
    expect(read.message.origin).toBe("peer_mail");
    service.executeForSession("parent-1", "ack", { id: sent.id });
    const status = service.executeForSession("child-1", "status", { id: sent.id }) as { acked: boolean };
    expect(status.acked).toBe(true);

    const siblingSent = service.executeForSession("child-1", "send", {
      to: sibling.address,
      key: "k-2",
      body: "please check client types",
    }) as { status: string };
    expect(siblingSent.status).toBe("queued");

    const otherGrant = await service.reserveDelegation(
      {
        parentSessionID: "parent-2",
        parentAgent: "poteto",
        kind: "native",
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
    service.activateDelegation({
      reservationId: otherGrant.reservationId,
      nativeSessionID: "child-other",
      agent: "general",
    });
    expect(() =>
      service.executeForSession("child-other", "send", {
        to: grant.address,
        key: "k-cross",
        body: "cross tree",
      }),
    ).toThrow("recipient_unavailable");

    service.executeForSession("child-1", "close", {});
    expect(() =>
      service.executeForSession("parent-1", "send", {
        to: grant.address,
        key: "k-closed",
        body: "closed",
      }),
    ).toThrow("recipient_unavailable");
  });

  it("serves ACP mail over HTTP MCP with per-mailbox bearer credentials", async () => {
    const grant = await service.reserveDelegation(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        kind: "acp",
        alias: "acp-one",
        title: "ACP One",
      },
      ctx,
    );
    expect(grant.acp).toBeDefined();
    const access = grant.acp!;
    service.activateDelegation({
      reservationId: grant.reservationId,
      acpTaskID: "acp_task_1",
      acpSessionID: "acp_session_1",
      agent: "gemini",
    });

    const rpc = async (method: string, params?: unknown, token = access.token) => {
      const response = await fetch(access.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) }),
      });
      // Test assertions inspect loose JSON-RPC shapes.
      const body = (await response.json()) as any;
      return { status: response.status, body };
    };

    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.body.result.serverInfo.name).toBe("opencode-mailbox");
    const list = await rpc("tools/list");
    expect(list.body.result.tools[0].name).toBe("mailbox");
    const directory = await rpc("tools/call", { name: "mailbox", arguments: { action: "directory" } });
    expect(directory.body.result.isError).toBe(false);
    const sent = await rpc("tools/call", {
      name: "mailbox",
      arguments: { action: "send", to: "parent", key: "acp-k1", body: "from acp", kind: "finding" },
    });
    expect(sent.body.result.isError).toBe(false);
    const parsed = JSON.parse(sent.body.result.content[0].text);
    expect(parsed.status).toBe("queued");
    const inbox = service.executeForSession("parent-1", "inbox", {}) as { messages: unknown[] };
    expect(inbox.messages).toHaveLength(1);

    const unauthenticated = await fetch(access.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthenticated.status).toBe(401);
    const badToken = await rpc("tools/list", undefined, "wrong-token");
    expect(badToken.status).toBe(401);
    expect(badToken.body.error.message).toBe("Unauthenticated");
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

    const grant = await service.reserveDelegation(
      { parentSessionID: "parent-1", parentAgent: "poteto", kind: "native", alias: "worker" },
      ctx,
    );
    const activated = service.activateDelegation({
      reservationId: grant.reservationId,
      nativeSessionID: "child-1",
      agent: "general",
      title: "Worker",
    });

    const sibling = await service.reserveDelegation(
      { parentSessionID: "parent-1", parentAgent: "poteto", kind: "native", alias: "peer" },
      ctx,
    );
    service.activateDelegation({
      reservationId: sibling.reservationId,
      nativeSessionID: "child-2",
      agent: "general",
    });

    const sent = service.executeForSession("child-2", "send", {
      to: grant.address,
      key: "peer-1",
      body: "unread before resume",
      kind: "finding",
    }) as { id: string };

    expect(() =>
      MailboxRpc.methods.reserveDelegation.input.parse({
        parentSessionID: "parent-1",
        kind: "native",
      }),
    ).not.toThrow();
    expect(() =>
      MailboxRpc.methods.reserveDelegation.input.parse({
        parentSessionID: "parent-1",
        kind: "native",
        sessionID: "child-1",
      }),
    ).not.toThrow();

    const beforeReuseUpdatedAt = Date.now() - 60_000;
    const beforeReuseExpiresAt = Date.now() + 60_000;
    service.store.db
      .prepare("UPDATE mailboxes SET updated_at = ?, expires_at = ? WHERE id = ?")
      .run(beforeReuseUpdatedAt, beforeReuseExpiresAt, grant.reservationId);

    const reused = await service.reserveDelegation(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        kind: "native",
        sessionID: "child-1",
        alias: "worker-renamed",
      },
      ctx,
    );
    expect(reused.reservationId).toBe(grant.reservationId);
    expect(reused.address).toBe(grant.address);
    expect(reused.parentAddress).toBe(grant.parentAddress);
    expect(reused.constantBlock).toBe(grant.constantBlock);
    expect(reused.acp).toBeUndefined();

    const afterReuse = service.store.getMailbox(grant.reservationId)!;
    expect(afterReuse.updated_at).toBeGreaterThan(beforeReuseUpdatedAt);
    expect(afterReuse.expires_at).toBeGreaterThan(beforeReuseExpiresAt);
    expect(afterReuse.expires_at - afterReuse.updated_at).toBe(CHILD_IDLE_TTL_MS);
    expect(afterReuse.generation).toBe(activated.generation);

    const beforeReactivateUpdatedAt = Date.now() - 60_000;
    const beforeReactivateExpiresAt = Date.now() + 60_000;
    service.store.db
      .prepare("UPDATE mailboxes SET updated_at = ?, expires_at = ? WHERE id = ?")
      .run(beforeReactivateUpdatedAt, beforeReactivateExpiresAt, grant.reservationId);

    const reactivated = service.activateDelegation({
      reservationId: reused.reservationId,
      nativeSessionID: "child-1",
      agent: "general",
    });
    expect(reactivated.id).toBe(activated.id);
    expect(reactivated.address).toBe(activated.address);
    expect(reactivated.state).toBe("active");
    expect(reactivated.generation).toBe(activated.generation);
    expect(reactivated.updated_at).toBeGreaterThan(beforeReactivateUpdatedAt);
    expect(reactivated.expires_at).toBeGreaterThan(beforeReactivateExpiresAt);
    expect(reactivated.expires_at - reactivated.updated_at).toBe(CHILD_IDLE_TTL_MS);

    expect(service.releaseDelegation(reused.reservationId)).toBe(false);
    expect(service.store.getMailbox(grant.reservationId)?.state).toBe("active");

    const directory = service.executeForSession("child-1", "directory", {}) as {
      contacts: Array<{ address: string }>;
    };
    const addresses = directory.contacts.map((contact) => contact.address);
    expect(addresses).toContain(grant.parentAddress);
    expect(addresses).toContain(sibling.address);

    const inbox = service.executeForSession("child-1", "inbox", {}) as { messages: Array<{ id: string }> };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.id).toBe(sent.id);

    const read = service.executeForSession("child-1", "read", { id: sent.id }) as { message: { body: string } };
    expect(read.message.body).toBe("unread before resume");
  });

  it("allocates a new mailbox on resume when none is active, closed, or expired", async () => {
    sessions.set("child-none", {
      id: "child-none",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });

    const first = await service.reserveDelegation(
      { parentSessionID: "parent-1", kind: "native", sessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(service.store.getMailbox(first.reservationId)?.state).toBe("pending");
    service.activateDelegation({
      reservationId: first.reservationId,
      nativeSessionID: "child-none",
      agent: "general",
    });

    service.executeForSession("child-none", "close", {});
    const afterClose = await service.reserveDelegation(
      { parentSessionID: "parent-1", kind: "native", sessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(afterClose.reservationId).not.toBe(first.reservationId);
    expect(afterClose.address).not.toBe(first.address);
    service.activateDelegation({
      reservationId: afterClose.reservationId,
      nativeSessionID: "child-none",
      agent: "general",
    });

    service.store.db
      .prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1_000, afterClose.reservationId);
    const afterExpiry = await service.reserveDelegation(
      { parentSessionID: "parent-1", kind: "native", sessionID: "child-none", alias: "alpha" },
      ctx,
    );
    expect(afterExpiry.reservationId).not.toBe(afterClose.reservationId);
    expect(afterExpiry.address).not.toBe(afterClose.address);
    expect(service.store.getMailbox(afterClose.reservationId)?.state).toBe("closed");

    service.store.db
      .prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1_000, afterExpiry.reservationId);
    expect(() =>
      service.activateDelegation({
        reservationId: afterExpiry.reservationId,
        nativeSessionID: "child-none",
        agent: "general",
      }),
    ).toThrow("mailbox_unavailable");
    expect(service.store.getMailbox(afterExpiry.reservationId)?.state).toBe("closed");
  });

  it("does not reuse an active child mailbox when its parent mailbox is closed", async () => {
    sessions.set("child-1", {
      id: "child-1",
      parentID: "parent-1",
      projectID: "proj_1",
      location: { directory: "/repo" },
    });

    const first = await service.reserveDelegation(
      { parentSessionID: "parent-1", parentAgent: "poteto", kind: "native", alias: "worker" },
      ctx,
    );
    service.activateDelegation({
      reservationId: first.reservationId,
      nativeSessionID: "child-1",
      agent: "general",
    });

    const oldParent = service.store.getMailboxByAddress(first.parentAddress)!;
    service.executeForSession("parent-1", "close", {});
    expect(service.store.getMailbox(oldParent.id)?.state).toBe("closed");
    expect(service.store.getMailbox(first.reservationId)?.state).toBe("active");

    const resumed = await service.reserveDelegation(
      {
        parentSessionID: "parent-1",
        parentAgent: "poteto",
        kind: "native",
        sessionID: "child-1",
        alias: "worker",
      },
      ctx,
    );
    expect(resumed.reservationId).not.toBe(first.reservationId);
    expect(resumed.address).not.toBe(first.address);
    expect(resumed.parentAddress).not.toBe(first.parentAddress);

    const newParent = service.store.getMailboxByAddress(resumed.parentAddress);
    expect(newParent?.state).toBe("active");

    const activatedNew = service.activateDelegation({
      reservationId: resumed.reservationId,
      nativeSessionID: "child-1",
      agent: "general",
    });
    expect(activatedNew.state).toBe("active");
    expect(service.store.getMailbox(first.reservationId)?.state).toBe("closed");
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
