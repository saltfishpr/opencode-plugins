import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { describe, expect, it, vi } from "vitest";

import type { AgentConfig } from "../src/config.js";
import type { SessionKind } from "../src/location.js";
import type { AgentCatalogService } from "../src/runtime/catalog.js";
import type { TaskManager } from "../src/runtime/task-manager.js";
import { registerAcpTools } from "../src/runtime/tools.js";

type SessionHookHandler = (event: SessionContext) => Promise<void> | void;

async function setupTools(kindBySession: Record<string, SessionKind>) {
  const hooks = new Map<string, SessionHookHandler>();
  const toolDescriptions = new Map<string, string>();
  const getAgents = vi.fn(async (): Promise<readonly AgentConfig[]> => [
    {
      id: "agy",
      name: "Antigravity",
      enabled: true,
      command: "agy",
      args: ["acp"],
      env: {},
      defaultMode: "agent",
    },
  ]);
  const markCompactionRequested = vi.fn();
  const cleanupLegacyTaskInstructions = vi.fn();

  const ctx = {
    tool: {
      transform: async (
        fn: (editor: {
          namespace: (spec: unknown) => void;
          add: (spec: { name: string; description: string }) => void;
        }) => void,
      ) => {
        fn({
          namespace: () => {},
          add: (spec) => {
            toolDescriptions.set(spec.name, spec.description);
          },
        });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async (name: string, handler: SessionHookHandler) => {
        hooks.set(name, handler);
        return { dispose: async () => {} };
      },
    },
  } as unknown as Plugin.Context;

  const registration = await registerAcpTools(ctx, {
    getSessionKind: async (sessionID) => kindBySession[sessionID] ?? "unknown",
    getAgents,
    catalog: {} as AgentCatalogService,
    taskManager: {
      markCompactionRequested,
      cleanupLegacyTaskInstructions,
      takeTaskContextMessage: async () => null,
    } as unknown as TaskManager,
  });

  return {
    hooks,
    toolDescriptions,
    getAgents,
    markCompactionRequested,
    cleanupLegacyTaskInstructions,
    registration,
  };
}

function makeEvent(sessionID: string): SessionContext {
  return {
    sessionID,
    tools: {
      acp_agents: { description: "agents" },
      acp_delegate: { description: "static delegate description" },
      read: { description: "read" },
    },
  } as unknown as SessionContext;
}

describe("registerAcpTools prepareSessionTools", () => {
  it("keeps acp_delegate description static and avoids reading agents in primary sessions", async () => {
    const setup = await setupTools({ ses_primary: "primary" });

    expect(setup.toolDescriptions.get("delegate")).toContain("acp_agents()");
    expect(setup.toolDescriptions.get("delegate")).toContain("acp_agents({ agent })");

    for (const hookName of ["context", "compaction", "generate"]) {
      const event = makeEvent("ses_primary");
      await setup.hooks.get(hookName)!(event);
      expect(event.tools.acp_agents).toBeDefined();
      expect(event.tools.acp_delegate).toBeDefined();
      expect(event.tools.acp_delegate?.description).toBe("static delegate description");
    }

    expect(setup.getAgents).not.toHaveBeenCalled();
    expect(setup.cleanupLegacyTaskInstructions).toHaveBeenCalledTimes(1);
    expect(setup.cleanupLegacyTaskInstructions).toHaveBeenCalledWith("ses_primary");
    expect(setup.markCompactionRequested).toHaveBeenCalledTimes(1);
    expect(setup.markCompactionRequested).toHaveBeenCalledWith("ses_primary");

    await setup.registration.dispose();
  });

  it("removes ACP tools only for confirmed subagent sessions", async () => {
    const setup = await setupTools({ ses_sub: "subagent" });

    for (const hookName of ["context", "compaction", "generate"]) {
      const event = makeEvent("ses_sub");
      await setup.hooks.get(hookName)!(event);
      expect(event.tools.acp_agents).toBeUndefined();
      expect(event.tools.acp_delegate).toBeUndefined();
      expect(event.tools.read).toBeDefined();
    }

    expect(setup.cleanupLegacyTaskInstructions).toHaveBeenCalledTimes(1);
    expect(setup.cleanupLegacyTaskInstructions).toHaveBeenCalledWith("ses_sub");
    expect(setup.markCompactionRequested).toHaveBeenCalledTimes(1);
    expect(setup.markCompactionRequested).toHaveBeenCalledWith("ses_sub");

    await setup.registration.dispose();
  });

  it("leaves tools untouched when session kind is unknown", async () => {
    const setup = await setupTools({ ses_unknown: "unknown" });

    for (const hookName of ["context", "compaction", "generate"]) {
      const event = makeEvent("ses_unknown");
      await setup.hooks.get(hookName)!(event);
      expect(event.tools.acp_agents).toBeDefined();
      expect(event.tools.acp_delegate).toBeDefined();
      expect(event.tools.acp_delegate?.description).toBe("static delegate description");
    }

    expect(setup.getAgents).not.toHaveBeenCalled();
    expect(setup.cleanupLegacyTaskInstructions).not.toHaveBeenCalled();
    expect(setup.markCompactionRequested).toHaveBeenCalledTimes(1);
    expect(setup.markCompactionRequested).toHaveBeenCalledWith("ses_unknown");

    await setup.registration.dispose();
  });
});
