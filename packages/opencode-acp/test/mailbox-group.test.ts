import type { Plugin } from "@opencode/plugin";
import { describe, expect, it, vi } from "vitest";

import type { AgentConfig } from "../src/config.js";
import { createDefaultAdapterRegistry } from "../src/runtime/adapters/index.js";
import type { AcpClientPool } from "../src/runtime/client-pool.js";
import type { PermissionBridge } from "../src/runtime/permission-bridge.js";
import { TaskManager } from "../src/runtime/task-manager.js";
import type { StoredTaskRecord, TaskStore } from "../src/runtime/task-store.js";

describe("acp_delegate mailbox group follow-up normalization", () => {
  it("accepts the same unnormalized group name without warning and warns on a different group", async () => {
    const records = new Map<string, StoredTaskRecord>();
    const agentConfig: AgentConfig = {
      id: "mock-acp",
      name: "Mock ACP",
      enabled: true,
      command: "mock",
      args: [],
      env: {},
      defaultMode: "",
    };

    const reserveMcp = vi.fn(async (input: { group?: string }) => ({
      mailboxId: "mbx_1",
      state: "pending" as const,
      address: "mbx:abc/root/mock-acp",
      parentAddress: "mbx:abc/root",
      group: input.group !== undefined ? "api-team" : null,
      constantBlock: "mailbox enabled",
      mcp: {
        type: "http" as const,
        name: "opencode-mailbox" as const,
        url: "http://127.0.0.1:9999/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret" }],
      },
    }));

    const ctx = {
      location: { directory: "/repo", project: { id: "proj_1" } },
      rpc: () => ({
        reserveMcp,
        activateMcp: vi.fn(async () => ({ mailboxId: "mbx_1", address: "mbx:abc/root/mock-acp", generation: 1 })),
        releaseMailbox: vi.fn(async () => ({ released: true })),
      }),
      session: {
        context: async () => [],
        instructions: { entry: { list: async () => [], remove: async () => {} } },
        synthetic: vi.fn(async () => ({}) as never),
      },
    } as unknown as Plugin.Context;

    const neverResolveClient = new Promise<never>(() => {});
    const manager = new TaskManager({
      ctx,
      pool: {
        acquireClient: () => neverResolveClient,
        registerPermissionHandler: () => () => {},
      } as unknown as AcpClientPool,
      permissionBridge: {
        cancelAllForTask: vi.fn(),
        cancelAllForSession: vi.fn(),
        cancelAll: vi.fn(),
      } as unknown as PermissionBridge,
      store: {
        get: async (_sid: string, taskId: string) => records.get(taskId),
        put: async (record: StoredTaskRecord) => {
          records.set(record.id, record);
        },
        listBySession: async () => [...records.values()],
        deleteBySession: async () => [],
      } as unknown as TaskStore,
      getSessionKind: async () => "primary",
      getAgent: async (id) => (id === agentConfig.id ? agentConfig : undefined),
      getAgents: async () => [agentConfig],
      adapters: createDefaultAdapterRegistry(),
    });

    try {
      const initial = await manager.delegate(
        {
          agent: "mock-acp",
          prompt: "Start work",
          mailbox: { group: "API_Team" },
        },
        { sessionID: "root-1", agent: "poteto", messageID: "m1", callID: "c1" },
      );
      expect(initial.warning).toBeUndefined();

      const sameFollowUp = await manager.delegate(
        {
          task_id: initial.task.id,
          prompt: "Continue work",
          mailbox: { group: "API_Team" },
        },
        { sessionID: "root-1", agent: "poteto", messageID: "m2", callID: "c2" },
      );
      expect(sameFollowUp.warning).toBeUndefined();

      const diffFollowUp = await manager.delegate(
        {
          task_id: initial.task.id,
          prompt: "Redirect work",
          mailbox: { group: "UI_Team" },
        },
        { sessionID: "root-1", agent: "poteto", messageID: "m3", callID: "c3" },
      );
      expect(diffFollowUp.warning).toBe("Mailbox group cannot be changed on an existing ACP task; ignored.");
    } finally {
      await manager.dispose();
    }
  });
});
