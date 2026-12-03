import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import type { AcpClient, AcpSession, SessionEvent } from "./acp/index.js";
import type { ActiveTurnRegistration, AgentEntry, AgentManager } from "./agents.js";
import type { Config } from "./config.js";
import { AcpTaskManager, type TaskInteractions } from "./tasks.js";
import { registerTools } from "./tools.js";

class FakeSession {
  readonly sessionId: string;
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private readonly prompts: Array<{
    prompt: string;
    signal?: AbortSignal;
    resolve: (res: { stopReason: string }) => void;
    reject: (err: unknown) => void;
  }> = [];
  cancelled = 0;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  getSnapshot() {
    return {
      lifecycle: "active" as const,
      mode: null,
      configOptions: [],
    };
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitUpdate(update: SessionUpdate): void {
    for (const listener of this.listeners) {
      listener({ type: "update", update, revision: 1 });
    }
  }

  prompt(input: string, options?: { signal?: AbortSignal }): Promise<{ stopReason: string }> {
    return new Promise((resolve, reject) => {
      const entry = { prompt: input, signal: options?.signal, resolve, reject };
      this.prompts.push(entry);
      options?.signal?.addEventListener(
        "abort",
        () => {
          this.cancelled += 1;
          resolve({ stopReason: "cancelled" });
        },
        { once: true },
      );
    });
  }

  pendingPrompt(index = 0) {
    return this.prompts[index];
  }

  promptCount(): number {
    return this.prompts.length;
  }
}

function createHarness() {
  const sessions = new Map<string, FakeSession>();
  const turns = new Map<string, ActiveTurnRegistration>();
  let nextSession = 1;

  const client = {
    agentCapabilities: { sessionCapabilities: {} },
    getSession: (id: string) => sessions.get(id) as unknown as AcpSession | undefined,
    newSession: async () => {
      const id = `acp_ses_${nextSession++}`;
      const session = new FakeSession(id);
      sessions.set(id, session);
      return session as unknown as AcpSession;
    },
  } as unknown as AcpClient;

  const entry: AgentEntry = {
    agent: {
      id: "antigravity",
      name: "Antigravity",
      command: "agy",
      args: ["acp"],
      env: {},
      enabled: true,
      defaultMode: "",
    },
    executable: "/usr/local/bin/agy",
    client,
    catalog: {
      models: [{ id: "gemini-pro", name: "Gemini Pro", thoughts: [] }],
      defaultModel: "gemini-pro",
      modes: [],
      commands: [],
    },
    status: "ready",
    failure: "",
    locks: new Map(),
    paused: false,
    closed: false,
  };

  const config: Config = {
    revision: 1,
    logLevel: "error",
    agents: [entry.agent],
  };

  const agents = {
    get: (id: string) => (id === entry.agent.id ? entry : undefined),
    availability: () => ({ phase: "running" as const, exited: false, entry }),
    ensureClient: async () => client,
    lock: () => Promise.resolve(() => {}),
    registerTurn: (agentID: string, sessionID: string, reg: ActiveTurnRegistration) => {
      const key = `${agentID}:${sessionID}`;
      turns.set(key, reg);
      return () => turns.delete(key);
    },
  } as unknown as AgentManager;

  const synthetics: Array<Record<string, unknown>> = [];
  const ctx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        parentID: sessionID.startsWith("child_") ? "parent_1" : undefined,
        location: { directory: "/tmp/work" },
        model: { providerID: "anthropic", id: "claude-sonnet" },
      }),
      synthetic: async (input: Record<string, unknown>) => {
        synthetics.push(input);
      },
      hook: () => Promise.resolve({ dispose: async () => {} }),
    },
    agent: {
      list: async () => ({
        data: [
          { id: "acp-sub", name: "acp-sub", model: { providerID: "antigravity", id: "gemini-pro" } },
          { id: "native-sub", name: "native-sub", model: { providerID: "anthropic", id: "claude-sonnet" } },
        ],
      }),
    },
    tool: {
      transform: () => Promise.resolve({ dispose: async () => {} }),
      hook: () => Promise.resolve({ dispose: async () => {} }),
    },
  } as unknown as Plugin.Context;

  const interactions: TaskInteractions = {
    requestPermission: async () => ({ outcome: "cancelled" }),
    requestElicitation: async () => ({ action: "cancel" }),
  };

  return { sessions, turns, config, agents, synthetics, ctx, interactions };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("AcpTaskManager", () => {
  it("runs a background ACP task, tracks streaming updates, and delivers queued synthetic result", async () => {
    const h = createHarness();
    const manager = new AcpTaskManager(h.agents);

    const started = await manager.startOrContinue(h.ctx, h.config, h.interactions, {
      parentSessionID: "parent_1",
      cwd: "/tmp/work",
      agentID: "antigravity",
      description: "Inspect auth module",
      prompt: "Find auth bugs",
    });

    assert.equal(started.continued, false);
    assert.equal(started.task.status, "running");

    await flushMicrotasks();
    const fakeSession = h.sessions.get("acp_ses_1")!;
    assert.ok(fakeSession, "ACP root session should be created");

    // Simulate permission interaction toggling requires_action.
    const turnReg = h.turns.get("antigravity:acp_ses_1")!;
    turnReg.turn.onInteractionChange?.(1);
    assert.equal(manager.list("parent_1")[0]?.status, "requires_action");
    turnReg.turn.onInteractionChange?.(-1);
    assert.equal(manager.list("parent_1")[0]?.status, "running");

    fakeSession.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Found 1 bug in auth.ts." },
    });
    fakeSession.pendingPrompt(0)!.resolve({ stopReason: "end_turn" });

    await flushMicrotasks();

    const detail = manager.get("parent_1", started.task.id);
    assert.equal(detail?.status, "completed");
    assert.ok(detail?.entries.some((e) => e.kind === "text" && e.text.includes("Found 1 bug")));

    assert.equal(h.synthetics.length, 1);
    assert.equal(h.synthetics[0]?.["sessionID"], "parent_1");
    assert.equal(h.synthetics[0]?.["delivery"], "queue");
    assert.equal(h.synthetics[0]?.["resume"], true);
    assert.match(String(h.synthetics[0]?.["text"]), /kind="acp_task"/);
    assert.match(String(h.synthetics[0]?.["text"]), /Found 1 bug in auth\.ts\./);
  });

  it("steers a running task without emitting a cancelled report for the superseded round", async () => {
    const h = createHarness();
    const manager = new AcpTaskManager(h.agents);

    const started = await manager.startOrContinue(h.ctx, h.config, h.interactions, {
      parentSessionID: "parent_1",
      cwd: "/tmp/work",
      agentID: "antigravity",
      description: "Refactor parser",
      prompt: "Step 1",
    });

    await flushMicrotasks();
    const fakeSession = h.sessions.get("acp_ses_1")!;

    const steered = await manager.startOrContinue(h.ctx, h.config, h.interactions, {
      parentSessionID: "parent_1",
      cwd: "/tmp/work",
      taskID: started.task.id,
      prompt: "Focus only on lexer",
    });

    assert.equal(steered.continued, true);
    assert.equal(steered.steered, true);
    assert.equal(fakeSession.cancelled, 1);
    assert.equal(h.synthetics.length, 0, "steered round must not deliver a cancelled report");

    await flushMicrotasks();
    assert.equal(fakeSession.promptCount(), 2);
    fakeSession.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Lexer refactored." },
    });
    fakeSession.pendingPrompt(1)!.resolve({ stopReason: "end_turn" });
    await flushMicrotasks();

    assert.equal(h.synthetics.length, 1);
    assert.match(String(h.synthetics[0]?.["text"]), /Lexer refactored\./);
  });

  it("cancels tasks silently when parent session is deleted", async () => {
    const h = createHarness();
    const manager = new AcpTaskManager(h.agents);

    await manager.startOrContinue(h.ctx, h.config, h.interactions, {
      parentSessionID: "parent_1",
      cwd: "/tmp/work",
      agentID: "antigravity",
      description: "Long job",
      prompt: "Run forever",
    });

    await flushMicrotasks();
    manager.cancelSession("parent_1");
    await flushMicrotasks();

    assert.equal(manager.list("parent_1").length, 0);
    assert.equal(h.synthetics.length, 0);
  });
});

describe("registerTools subagent guard", () => {
  it("blocks native subagent tool from using an ACP provider", async () => {
    const h = createHarness();
    const manager = new AcpTaskManager(h.agents);
    let beforeHook: ((event: { tool: string; sessionID: string; input: unknown }) => Promise<void>) | undefined;

    (
      h.ctx.tool as unknown as {
        hook: (name: string, fn: typeof beforeHook) => Promise<{ dispose: () => Promise<void> }>;
      }
    ).hook = async (name, fn) => {
      if (name === "execute.before") beforeHook = fn;
      return { dispose: async () => {} };
    };

    await registerTools(h.ctx, {
      agents: h.agents,
      tasks: manager,
      getConfig: () => h.config,
      interactions: h.interactions,
    });

    assert.ok(beforeHook, "execute.before hook should be registered");

    await assert.rejects(
      () =>
        beforeHook!({
          tool: "subagent",
          sessionID: "parent_1",
          input: { agent: "native-sub", model: "antigravity/gemini-pro", prompt: "hi", description: "test" },
        }),
      /acp_delegate/,
    );

    await assert.rejects(
      () =>
        beforeHook!({
          tool: "subagent",
          sessionID: "parent_1",
          input: { agent: "acp-sub", prompt: "hi", description: "test" },
        }),
      /acp_delegate/,
    );

    // Native model on native subagent is allowed.
    await beforeHook!({
      tool: "subagent",
      sessionID: "parent_1",
      input: { agent: "native-sub", prompt: "hi", description: "test" },
    });
  });
});
