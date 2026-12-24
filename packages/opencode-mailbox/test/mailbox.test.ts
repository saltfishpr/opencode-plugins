import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MailboxService } from "../src/service.js";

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
});
