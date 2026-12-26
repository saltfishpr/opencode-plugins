import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TimelineToolCallItem } from "../src/acp/index.js";
import type { AgentConfig } from "../src/config.js";
import {
  AgentAdapterRegistry,
  createDefaultAdapterRegistry,
  type AdapterSessionContext,
  type AgentAdapter,
  type AgentMatchContext,
  type LocalImageStore,
} from "../src/runtime/adapters/index.js";

const storeFactory = vi.hoisted(() => ({ allocations: 0 }));

vi.mock("../src/runtime/adapters/local-image-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/adapters/local-image-store.js")>();
  return {
    ...actual,
    createLocalImageStore: (cwd: string) => {
      storeFactory.allocations += 1;
      return actual.createLocalImageStore(cwd);
    },
  };
});

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    args: [],
    env: {},
    enabled: true,
    defaultMode: "",
    ...overrides,
  };
}

function makeMatchContext(overrides: Partial<AgentMatchContext> = {}): AgentMatchContext {
  return {
    agentId: "agy",
    agentConfig: makeAgentConfig(),
    agentInfo: null,
    agentCapabilities: null,
    ...overrides,
  };
}

function makeToolCall(overrides: Partial<TimelineToolCallItem> = {}): TimelineToolCallItem {
  return {
    type: "tool_call",
    seq: 1,
    turn: 1,
    toolCallId: "call-1",
    title: "read_file",
    name: "read_file",
    kind: "read",
    status: "completed",
    content: [],
    locations: [],
    diffs: [],
    terminals: [],
    sessions: [],
    ...overrides,
  };
}

describe("AgentAdapterRegistry", () => {
  beforeEach(() => {
    storeFactory.allocations = 0;
  });

  it("returns a noop projector for a standard ACP agent and never allocates a local image store", () => {
    const registry = createDefaultAdapterRegistry();
    const ctx = {
      taskId: "task-1",
      cwd: "/workspace",
      agentId: "codex",
      agentConfig: makeAgentConfig({ id: "codex", name: "Codex", command: "codex" }),
      agentInfo: { name: "Codex ACP", version: "1.0.0" },
      agentCapabilities: null,
    } satisfies Omit<AdapterSessionContext, "getLocalImageStore">;

    const projector = registry.createSessionProjector(ctx);
    const toolItem = makeToolCall();
    const messageItem = {
      type: "agent_message" as const,
      seq: 2,
      turn: 1,
      messageId: null,
      content: [],
      text: "hello",
    };

    expect(projector.adapterId).toBeNull();
    expect(projector.isNoop).toBe(true);
    expect(projector.projectItem(toolItem)).toBe(toolItem);
    expect(projector.projectItem(messageItem)).toBe(messageItem);
    expect(storeFactory.allocations).toBe(0);
    projector.dispose();
    expect(storeFactory.allocations).toBe(0);
  });

  it("matches tiers in order: agentInfo name, command basename, then agentId fallback", () => {
    const byId: AgentAdapter = {
      id: "id-only",
      match: { agentIds: ["worker"] },
      createTimelineProjector: () => ({}),
    };
    const byCommand: AgentAdapter = {
      id: "by-command",
      match: { commands: ["agy"] },
      createTimelineProjector: () => ({}),
    };
    const byInfo: AgentAdapter = {
      id: "by-info",
      match: { agentInfoNames: ["antigravity acp server"] },
      createTimelineProjector: () => ({}),
    };

    const commandRegistry = new AgentAdapterRegistry([byId, byCommand]);
    expect(
      commandRegistry.resolve(
        makeMatchContext({
          agentId: "worker",
          agentConfig: makeAgentConfig({ command: "C:\\Tools\\agy.exe" }),
          agentInfo: null,
        }),
      )?.id,
    ).toBe("by-command");

    const infoRegistry = new AgentAdapterRegistry([byId, byCommand, byInfo]);
    expect(
      infoRegistry.resolve(
        makeMatchContext({
          agentId: "worker",
          agentConfig: makeAgentConfig({ command: "agy" }),
          agentInfo: { name: "Antigravity ACP Server", version: "1.0.0" },
        }),
      )?.id,
    ).toBe("by-info");
  });

  it("matches command basenames case-insensitively and strips executable suffixes", () => {
    const registry = createDefaultAdapterRegistry();
    for (const command of ["agy", "/usr/local/bin/AGY", "C:\\Tools\\agy.exe", "agy.CMD", "agy.bat"]) {
      expect(
        registry.resolve(
          makeMatchContext({
            agentId: "custom-id",
            agentConfig: makeAgentConfig({ id: "custom-id", command }),
            agentInfo: null,
          }),
        )?.id,
      ).toBe("agy");
    }
  });

  it("falls back to agentId only when agentInfo is null and there is no command signal", () => {
    const registry = createDefaultAdapterRegistry();

    expect(
      registry.resolve(
        makeMatchContext({
          agentId: "agy",
          agentConfig: undefined,
          agentInfo: null,
        }),
      )?.id,
    ).toBe("agy");
    expect(
      registry.resolve(
        makeMatchContext({
          agentId: "agy",
          agentConfig: makeAgentConfig({ command: "" }),
          agentInfo: null,
        }),
      )?.id,
    ).toBe("agy");
    expect(
      registry.resolve(
        makeMatchContext({
          agentId: "agy",
          agentConfig: makeAgentConfig({ command: "codex" }),
          agentInfo: null,
        }),
      ),
    ).toBeUndefined();
    expect(
      registry.resolve(
        makeMatchContext({
          agentId: "agy",
          agentConfig: undefined,
          agentInfo: { name: "Codex ACP", version: "1.0.0" },
        }),
      ),
    ).toBeUndefined();
  });

  it("does not match agentId agy when the configured command is codex", () => {
    const registry = createDefaultAdapterRegistry();
    const projector = registry.createSessionProjector({
      taskId: "task-1",
      cwd: "/workspace",
      agentId: "agy",
      agentConfig: makeAgentConfig({ id: "agy", command: "codex" }),
      agentInfo: null,
      agentCapabilities: null,
    });

    expect(projector.adapterId).toBeNull();
    expect(projector.isNoop).toBe(true);
    expect(storeFactory.allocations).toBe(0);
  });

  it("matches a custom id whose command is agy", () => {
    const registry = createDefaultAdapterRegistry();
    const projector = registry.createSessionProjector({
      taskId: "task-1",
      cwd: "/workspace",
      agentId: "agy-work",
      agentConfig: makeAgentConfig({ id: "agy-work", command: "agy" }),
      agentInfo: null,
      agentCapabilities: null,
    });

    expect(projector.adapterId).toBe("agy");
    expect(projector.isNoop).toBe(false);
  });

  it("lets an adapter matches predicate further restrict a candidate", () => {
    const blocked: AgentAdapter = {
      id: "blocked",
      match: { commands: ["agy"] },
      matches: () => false,
      createTimelineProjector: () => ({}),
    };
    const allowed: AgentAdapter = {
      id: "allowed",
      match: { commands: ["agy"] },
      matches: (ctx) => ctx.agentId === "agy",
      createTimelineProjector: () => ({}),
    };
    const ctx = makeMatchContext();
    const registry = new AgentAdapterRegistry([blocked, allowed]);
    expect(registry.resolve(ctx)?.id).toBe("allowed");

    const blockedOnly = new AgentAdapterRegistry([blocked]);
    expect(blockedOnly.resolve(ctx)).toBeUndefined();
  });

  it("returns a noop projector when the matched adapter has no timeline projector", () => {
    const registry = new AgentAdapterRegistry([
      {
        id: "matches-only",
        match: { agentIds: ["custom"] },
      },
    ]);
    const projector = registry.createSessionProjector({
      taskId: "task-1",
      cwd: "/workspace",
      agentId: "custom",
      agentConfig: makeAgentConfig({ id: "custom", command: "" }),
      agentInfo: null,
      agentCapabilities: null,
    });
    const toolItem = makeToolCall();

    expect(projector.adapterId).toBe("matches-only");
    expect(projector.isNoop).toBe(true);
    expect(projector.projectItem(toolItem)).toBe(toolItem);
    expect(storeFactory.allocations).toBe(0);
  });

  it("projects tool calls only and leaves other timeline items untouched", () => {
    let calls = 0;
    const registry = new AgentAdapterRegistry([
      {
        id: "custom",
        match: { agentIds: ["custom"] },
        createTimelineProjector: () => ({
          projectToolCall(item) {
            calls += 1;
            return { ...item, title: "projected" };
          },
        }),
      },
    ]);
    const projector = registry.createSessionProjector({
      taskId: "task-1",
      cwd: "/workspace",
      agentId: "custom",
      agentConfig: makeAgentConfig({ id: "custom", command: "" }),
      agentInfo: null,
      agentCapabilities: null,
    });
    const toolItem = makeToolCall();
    const messageItem = {
      type: "agent_message" as const,
      seq: 2,
      turn: 1,
      messageId: null,
      content: [],
      text: "hello",
    };

    expect(projector.isNoop).toBe(false);
    expect(projector.projectItem(toolItem)).toMatchObject({ title: "projected" });
    expect(projector.projectItem(messageItem)).toBe(messageItem);
    expect(calls).toBe(1);
  });

  it("allocates the local image store lazily and only once per session projector", () => {
    let capturedCtx: AdapterSessionContext | undefined;
    let firstStore: LocalImageStore | undefined;
    let secondStore: LocalImageStore | undefined;
    const registry = new AgentAdapterRegistry([
      {
        id: "lazy",
        match: { agentIds: ["lazy"] },
        createTimelineProjector: (ctx) => {
          capturedCtx = ctx;
          return {
            projectToolCall(item) {
              if (item.name === "with-store") {
                firstStore = ctx.getLocalImageStore();
                secondStore = ctx.getLocalImageStore();
              }
              return item;
            },
          };
        },
      },
    ]);
    const projector = registry.createSessionProjector({
      taskId: "task-1",
      cwd: "/workspace",
      agentId: "lazy",
      agentConfig: makeAgentConfig({ id: "lazy", command: "" }),
      agentInfo: null,
      agentCapabilities: null,
    });
    const plainItem = makeToolCall({ name: "plain", kind: "other" });
    const storeItem = makeToolCall({ name: "with-store", kind: "other" });

    expect(capturedCtx).toBeDefined();
    expect(storeFactory.allocations).toBe(0);
    projector.projectItem(plainItem);
    expect(storeFactory.allocations).toBe(0);
    projector.projectItem(storeItem);
    expect(storeFactory.allocations).toBe(1);
    expect(firstStore).toBeDefined();
    expect(firstStore).toBe(secondStore);
    projector.dispose();
    expect(storeFactory.allocations).toBe(1);
  });

  it("falls back to noop and the original item when adapter creation, projection or disposal throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const createFailure = new AgentAdapterRegistry([
        {
          id: "create-failure",
          match: { agentIds: ["create-failure"] },
          createTimelineProjector: () => {
            throw new Error("/secret/path content");
          },
        },
      ]);
      const createProjector = createFailure.createSessionProjector({
        taskId: "task-1",
        cwd: "/workspace",
        agentId: "create-failure",
        agentConfig: makeAgentConfig({ id: "create-failure", command: "" }),
        agentInfo: null,
        agentCapabilities: null,
      });
      const toolItem = makeToolCall();
      expect(createProjector.isNoop).toBe(true);
      expect(createProjector.projectItem(toolItem)).toBe(toolItem);
      createProjector.dispose();

      const runtimeFailure = new AgentAdapterRegistry([
        {
          id: "runtime-failure",
          match: { agentIds: ["runtime-failure"] },
          createTimelineProjector: () => ({
            projectToolCall: () => {
              throw new Error("/secret/path content");
            },
            dispose: () => {
              throw new Error("/secret/path content");
            },
          }),
        },
      ]);
      const runtimeProjector = runtimeFailure.createSessionProjector({
        taskId: "task-1",
        cwd: "/workspace",
        agentId: "runtime-failure",
        agentConfig: makeAgentConfig({ id: "runtime-failure", command: "" }),
        agentInfo: null,
        agentCapabilities: null,
      });
      expect(runtimeProjector.isNoop).toBe(false);
      expect(runtimeProjector.projectItem(toolItem)).toBe(toolItem);
      expect(() => runtimeProjector.dispose()).not.toThrow();

      const logged = warn.mock.calls.flat().join(" ");
      expect(logged).not.toContain("/secret/path");
      expect(logged).not.toContain("content");
    } finally {
      warn.mockRestore();
    }
  });
});
