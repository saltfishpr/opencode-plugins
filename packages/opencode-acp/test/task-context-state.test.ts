import type { Plugin } from "@opencode/plugin";
import { describe, expect, it } from "vitest";

import { createDefaultAdapterRegistry } from "../src/runtime/adapters/index.js";
import type { AcpClientPool } from "../src/runtime/client-pool.js";
import type { PermissionBridge } from "../src/runtime/permission-bridge.js";
import { TaskManager } from "../src/runtime/task-manager.js";
import type { StoredTaskRecord, TaskStore } from "../src/runtime/task-store.js";

function makeRecord(overrides: Partial<StoredTaskRecord> = {}): StoredTaskRecord {
  return {
    id: "acp_1234567890abcdef",
    opencodeSessionId: "ses_test_1",
    location: "/tmp/test-location",
    agentId: "agent-a",
    agentName: "Agent A",
    acpSessionId: "acp_ses_1",
    title: "Background task",
    model: null,
    thinkingLevel: null,
    status: "running",
    error: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createFakeCtx(): Plugin.Context {
  return {
    location: { directory: "/tmp/test-location" },
    session: {
      context: async () => [],
      instructions: {
        entry: {
          list: async () => [],
          remove: async () => {},
        },
      },
      synthetic: async () => ({}) as never,
    },
  } as unknown as Plugin.Context;
}

describe("TaskManager task context state", () => {
  it("transient getSessionKind='unknown' permanently suppresses task context snapshots", async () => {
    const records = [makeRecord({ status: "completed" })];
    let calls = 0;
    const manager = new TaskManager({
      ctx: createFakeCtx(),
      pool: {} as AcpClientPool,
      permissionBridge: {
        cancelAllForTask() {},
        cancelAllForSession() {},
        cancelAll() {},
      } as unknown as PermissionBridge,
      store: { listBySession: async () => records } as unknown as TaskStore,
      getSessionKind: async () => {
        calls += 1;
        return calls === 1 ? "unknown" : "primary";
      },
      getAgent: async () => undefined,
      getAgents: async () => [],
      adapters: createDefaultAdapterRegistry(),
    });

    // Step 1: transient lookup failure returns "unknown".
    const step1 = await manager.takeTaskContextMessage("ses_test_1");
    expect(step1).toBeNull();

    // Step 2: getSessionKind has recovered to "primary", so stored tasks should now be emitted.
    const step2 = await manager.takeTaskContextMessage("ses_test_1");
    expect(step2).toEqual(expect.stringContaining("acp_1234567890abcdef"));
  });

  it("markTaskContextStale arriving during an in-flight unchanged refresh is erased", async () => {
    const records = [makeRecord({ status: "running" })];
    let releaseSecondList: (() => void) | undefined;
    let listCalls = 0;

    const manager = new TaskManager({
      ctx: createFakeCtx(),
      pool: {} as AcpClientPool,
      permissionBridge: {
        cancelAllForTask() {},
        cancelAllForSession() {},
        cancelAll() {},
      } as unknown as PermissionBridge,
      store: {
        listBySession: async () => {
          listCalls += 1;
          if (listCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondList = resolve;
            });
          }
          return records;
        },
      } as unknown as TaskStore,
      getSessionKind: async () => "primary",
      getAgent: async () => undefined,
      getAgents: async () => [],
      adapters: createDefaultAdapterRegistry(),
    });

    // Step 1: initial snapshot emitted.
    const step1 = await manager.takeTaskContextMessage("ses_test_1");
    expect(step1).toContain("acp_1234567890abcdef");

    // Task context marked dirty (e.g. steer with same title/status or permission delta +1/-1).
    manager.markTaskContextDirty("ses_test_1");
    const inFlight = manager.takeTaskContextMessage("ses_test_1");
    await Promise.resolve();

    // Compaction ends while listBySession is in flight.
    manager.markTaskContextStale("ses_test_1");
    releaseSecondList!();

    const step2 = await inFlight;
    const step3 = await manager.takeTaskContextMessage("ses_test_1");

    // Either step2 or step3 must re-emit the snapshot after markTaskContextStale().
    expect(step2 ?? step3).toEqual(expect.stringContaining("acp_1234567890abcdef"));
  });
});
