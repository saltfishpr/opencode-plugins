import type { Plugin } from "@opencode/plugin";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import type { StorageDomain } from "@opencode/plugin/promise/storage";
import {
  Error as ToolError,
  type ToolContext,
  type ToolEditor,
  type Info as ToolInfo,
  type Result as ToolResult,
} from "@opencode/plugin/promise/tool";
import { vi } from "vitest";

import plugin from "../src/index.js";

export interface MockPermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface MockSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  permissions?: MockPermissionRule[];
}

export interface MockBrowserTab {
  id: string;
  url: string;
  title: string;
}

export interface MockHarnessOptions {
  readonly directory?: string;
  readonly projectDirectory?: string;
  readonly sharedStorage?: Map<string, unknown>;
  readonly initialSessions?: readonly MockSession[];
  readonly initialTabs?: readonly MockBrowserTab[];
  readonly skills?: ReadonlyArray<{ id: string; content: string }>;
  readonly connected?: boolean;
  readonly extraTools?: ReadonlyArray<ToolInfo & { readonly id: string }>;
  readonly onScreenshot?: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>;
  readonly onNavigate?: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>;
  readonly onTabsClose?: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>;
  readonly onTabsList?: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>;
  readonly onTraceStart?: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>;
  readonly onTraceStop?: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>;
  readonly onPermissionAssert?: (input: Record<string, unknown>) => Promise<void>;
  readonly onInstructionPut?: (input: { sessionID: string; key: string; value: string }) => Promise<void>;
}

export function createMockStorage(backing = new Map<string, unknown>()): {
  readonly data: Map<string, unknown>;
  readonly storage: StorageDomain;
} {
  const storage: StorageDomain = {
    get: async (key) => backing.get(key) as never,
    set: async (key, value) => {
      backing.set(key, structuredClone(value));
    },
    remove: async (key) => {
      backing.delete(key);
    },
    scan: async ({ prefix, after, limit }) => {
      const keys = Array.from(backing.keys())
        .filter((k) => (prefix === undefined || k.startsWith(prefix)) && (after === undefined || k > after))
        .sort();
      const max = limit ?? keys.length;
      const slice = keys.slice(0, max);
      const next = keys.length > slice.length ? slice[slice.length - 1] : undefined;
      return {
        entries: slice.map((key) => ({ key, value: structuredClone(backing.get(key)) as never })),
        ...(next !== undefined ? { next } : {}),
      };
    },
  };
  return { data: backing, storage };
}

export function createToolContext(
  sessionID: string,
  overrides: Partial<{
    agent: string;
    messageID: string;
    id: string;
    signal: AbortSignal;
  }> = {},
): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    agent: (overrides.agent ?? "general") as ToolContext["agent"],
    messageID: (overrides.messageID ?? "msg_test") as ToolContext["messageID"],
    id: (overrides.id ?? "call_test") as ToolContext["id"],
    signal: overrides.signal ?? new AbortController().signal,
    progress: async () => {},
    tool: {
      call: () => {
        throw new Error("nested tool call unused");
      },
    } as unknown as ToolContext["tool"],
  };
}

export async function setupPluginHarness(options: MockHarnessOptions = {}) {
  const directory = options.directory ?? "/workspace";
  const projectDirectory = options.projectDirectory ?? directory;
  const { data: storageData, storage } = createMockStorage(options.sharedStorage);

  const sessions = new Map<string, MockSession>();
  for (const session of options.initialSessions ?? [
    {
      id: "ses_root",
      title: "Root",
      agent: "build",
      permissions: [{ action: "browser", resource: "*", effect: "allow" }],
    },
  ]) {
    sessions.set(session.id, { ...session, permissions: session.permissions ? [...session.permissions] : undefined });
  }

  let nextTabSeq = 1;
  const desktopTabs = new Map<string, MockBrowserTab>();
  for (const tab of options.initialTabs ?? []) {
    desktopTabs.set(tab.id, { ...tab });
  }
  let focusedTabID: string | null = options.initialTabs?.[0]?.id ?? null;
  let connected = options.connected ?? true;

  const instructions = new Map<string, Map<string, string>>();
  const instructionCalls: Array<{ op: "put" | "remove"; sessionID: string; key: string; value?: string }> = [];
  const promptCalls = vi.fn(async () => {});
  const syntheticCalls = vi.fn(async () => {});
  const permissionAsserts: Array<Record<string, unknown>> = [];

  const promptHooks: Array<(event: { sessionID: string }) => Promise<void> | void> = [];
  const forkHooks: Array<(event: { sessionID: string }) => Promise<void> | void> = [];
  const stepHooks: Array<
    (event: {
      sessionID: string;
      first: boolean;
      messages: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }>;
    }) => Promise<void> | void
  > = [];
  const executeBeforeHooks: Array<(event: { tool: string; sessionID: string }) => Promise<void> | void> = [];
  const permissionEvalHooks: Array<(event: PermissionEvaluation) => Promise<void> | void> = [];
  let transformCallback: ((editor: ToolEditor) => void) | undefined;
  let rpcHandlers: Record<
    string,
    (input: unknown, callCtx: { error: (tag: string, msg: string, data: unknown) => unknown }) => Promise<unknown>
  > = {};

  const eventQueue: Array<{ type: string; data: Record<string, unknown> }> = [];
  let eventWaiter: (() => void) | undefined;
  let eventsClosed = false;

  const emitEvent = (type: string, data: Record<string, unknown>) => {
    eventQueue.push({ type, data });
    eventWaiter?.();
    eventWaiter = undefined;
  };

  const makeBrowserTool = (
    id: string,
    execute: (input: Record<string, unknown>, toolCtx: ToolContext) => Promise<ToolResult>,
    inputSchema: unknown = { type: "object", properties: {} },
    description = `Mock ${id}`,
  ): ToolInfo & { readonly id: string } =>
    ({
      id,
      name: id,
      description,
      input: inputSchema,
      options: { namespace: "browser", permission: "browser", codemode: true },
      execute: execute as ToolInfo["execute"],
    }) as unknown as ToolInfo & { readonly id: string };

  const currentBrowserState = () => ({
    connected,
    tabs: Array.from(desktopTabs.values()).map((t) => ({ ...t })),
    focusedTabID,
  });

  const buildBaseTools = (): Array<ToolInfo & { readonly id: string }> => [
    makeBrowserTool("browser_tabs_list", async (input, toolCtx) => {
      if (options.onTabsList) return options.onTabsList(input, toolCtx);
      return {
        output: currentBrowserState(),
        content: `Unfiltered host summary: ${Array.from(desktopTabs.keys()).join(",")}`,
      };
    }),
    makeBrowserTool("browser_tabs_open", async (input) => {
      const url = typeof input.url === "string" ? input.url : undefined;
      // Simulate Desktop same-URL deduplication when non-blank URL is passed directly to tabs.open.
      if (url !== undefined && url !== "about:blank") {
        for (const existing of desktopTabs.values()) {
          if (existing.url === url) {
            if (input.focus !== false) focusedTabID = existing.id;
            return { output: { ...existing } };
          }
        }
      }
      const id = `tab_${nextTabSeq++}`;
      const tab: MockBrowserTab = { id, url: url ?? "about:blank", title: "" };
      desktopTabs.set(id, tab);
      if (input.focus === true) focusedTabID = id;
      return { output: { ...tab } };
    }),
    makeBrowserTool("browser_tabs_close", async (input, toolCtx) => {
      if (options.onTabsClose) return options.onTabsClose(input, toolCtx);
      const tabID = String(input.tabID ?? "");
      desktopTabs.delete(tabID);
      if (focusedTabID === tabID) {
        focusedTabID = desktopTabs.keys().next().value ?? null;
      }
      return {
        output: currentBrowserState(),
        content: `Remaining unfiltered tabs: ${Array.from(desktopTabs.keys()).join(",")}`,
      };
    }),
    makeBrowserTool("browser_navigate", async (input, toolCtx) => {
      if (options.onNavigate) return options.onNavigate(input, toolCtx);
      const tabID = String(input.tabID ?? "");
      const tab = desktopTabs.get(tabID);
      if (!tab) throw new ToolError({ message: `missing tab ${tabID}` });
      const nextUrl =
        typeof input.url === "string"
          ? input.url
          : typeof input.path === "string"
            ? `workspace://${String(toolCtx.sessionID)}/${input.path}`
            : tab.url;
      tab.url = nextUrl;
      tab.title = `Title for ${nextUrl}`;
      return { output: { ...tab } };
    }),
    makeBrowserTool("browser_back", async (input) => {
      const tab = desktopTabs.get(String(input.tabID ?? ""));
      if (!tab) throw new ToolError({ message: "missing tab" });
      tab.url = `${tab.url}#back`;
      tab.title = "Back Page";
      return { output: { ...tab } };
    }),
    makeBrowserTool("browser_snapshot", async (input) => {
      const tab = desktopTabs.get(String(input.tabID ?? ""));
      if (!tab) throw new ToolError({ message: "missing tab" });
      return { output: { tabID: tab.id, url: tab.url, tree: "document" } };
    }),
    makeBrowserTool("browser_screenshot", async (input, toolCtx) => {
      if (options.onScreenshot) return options.onScreenshot(input, toolCtx);
      const tabID = String(input.tabID ?? "");
      return {
        output: { tabID, path: `/cache/browser-exports/mock/${tabID}.png` },
        content: [
          {
            type: "file",
            mime: "image/png",
            uri: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
      };
    }),
    makeBrowserTool("browser_trace_start", async (input, toolCtx) => {
      if (options.onTraceStart) return options.onTraceStart(input, toolCtx);
      return { output: { ok: true, tabID: String(input.tabID ?? "") } };
    }),
    makeBrowserTool("browser_trace_stop", async (input, toolCtx) => {
      if (options.onTraceStop) return options.onTraceStop(input, toolCtx);
      return { output: { ok: true, tabID: String(input.tabID ?? "") } };
    }),
    makeBrowserTool("browser_files_upload", async (input) => {
      return { output: { uploaded: input.paths ?? [] } };
    }),
    makeBrowserTool("browser_files_drop", async (input) => {
      return { output: { dropped: input.paths ?? [] } };
    }),
    makeBrowserTool("browser_files_get", async (input) => {
      return { output: { tabID: String(input.tabID ?? ""), path: "/cache/export.bin" } };
    }),
    ...(options.extraTools ?? []),
  ];

  const tools = new Map<string, ToolInfo & { readonly id: string }>();
  const applyTools = (list: ReadonlyArray<ToolInfo & { readonly id: string }>) => {
    tools.clear();
    for (const tool of list) {
      tools.set(tool.id, { ...tool });
    }
    if (transformCallback !== undefined) {
      const editor: ToolEditor = {
        list: () => Array.from(tools.values()),
        get: (id) => tools.get(id),
        namespace: () => {},
        add: () => {},
        update: (id, fn) => {
          const existing = tools.get(id);
          if (!existing) return;
          const draft = { ...existing };
          fn(draft as never);
          tools.set(id, draft);
        },
        remove: (id) => {
          tools.delete(id);
        },
      };
      transformCallback(editor);
    }
  };

  for (const tool of buildBaseTools()) {
    tools.set(tool.id, tool);
  }

  const ctx = {
    location: {
      directory,
      project: { id: "proj_1", directory: projectDirectory },
    },
    storage,
    skill: { list: async () => ({ data: options.skills ?? [] }) },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const s = sessions.get(sessionID);
        if (!s) throw new Error(`Session not found: ${sessionID}`);
        return { ...s, permissions: s.permissions ? [...s.permissions] : undefined };
      },
      update: async ({ sessionID, permissions }: { sessionID: string; permissions?: MockPermissionRule[] }) => {
        const s = sessions.get(sessionID);
        if (!s) throw new Error(`Session not found: ${sessionID}`);
        if (permissions !== undefined) {
          s.permissions = [...permissions];
        }
        return { ...s };
      },
      prompt: promptCalls,
      synthetic: syntheticCalls,
      hook: async (name: string, fn: never) => {
        if (name === "prompt") promptHooks.push(fn);
        if (name === "fork") forkHooks.push(fn);
        if (name === "experimental.step") stepHooks.push(fn);
        return { dispose: async () => {} };
      },
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: string }) => {
            if (options.onInstructionPut) await options.onInstructionPut(input);
            let map = instructions.get(input.sessionID);
            if (!map) {
              map = new Map();
              instructions.set(input.sessionID, map);
            }
            map.set(input.key, input.value);
            instructionCalls.push({ op: "put", ...input });
          },
          remove: async (input: { sessionID: string; key: string }) => {
            instructions.get(input.sessionID)?.delete(input.key);
            instructionCalls.push({ op: "remove", ...input });
          },
          list: async (input: { sessionID: string }) => {
            const map = instructions.get(input.sessionID);
            if (!map) return [];
            return Array.from(map.entries()).map(([key, value]) => ({ key, value }));
          },
        },
      },
    },
    tool: {
      transform: async (cb: (editor: ToolEditor) => void) => {
        transformCallback = cb;
        applyTools(Array.from(tools.values()));
        return { dispose: async () => {} };
      },
      hook: async (name: string, fn: never) => {
        if (name === "execute.before") executeBeforeHooks.push(fn);
        return { dispose: async () => {} };
      },
    },
    permission: {
      assert: async (input: Record<string, unknown>) => {
        permissionAsserts.push(input);
        if (options.onPermissionAssert) await options.onPermissionAssert(input);
      },
      hook: async (name: string, fn: never) => {
        if (name === "evaluate") permissionEvalHooks.push(fn);
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (eventQueue.length === 0 && !eventsClosed) {
                await new Promise<void>((resolve) => {
                  eventWaiter = resolve;
                });
              }
              if (eventQueue.length > 0) {
                return { done: false as const, value: eventQueue.shift()! };
              }
              return { done: true as const, value: undefined };
            },
            async return() {
              eventsClosed = true;
              eventWaiter?.();
              eventWaiter = undefined;
              return { done: true as const, value: undefined };
            },
          };
        },
      }),
    },
    rpc: {
      register: async (_def: unknown, handlers: typeof rpcHandlers) => {
        rpcHandlers = handlers;
        return { dispose: async () => {} };
      },
    },
  } as unknown as Plugin.Context;

  const rawCleanup = await plugin.setup(ctx);
  const cleanup = async () => {
    await rawCleanup?.();
  };

  const callTool = async (
    id: string,
    input: unknown,
    sessionID: string,
    toolCtxOverrides?: Parameters<typeof createToolContext>[1],
  ) => {
    const tool = tools.get(id);
    if (!tool) throw new Error(`missing tool ${id}`);
    return tool.execute(input as never, createToolContext(sessionID, toolCtxOverrides));
  };

  const callRpc = async <T = unknown>(method: string, input: unknown): Promise<T> => {
    const handler = rpcHandlers[method];
    if (!handler) throw new Error(`missing rpc method ${method}`);
    return (await handler(input, {
      error: (_tag, msg) => {
        throw new Error(msg);
      },
    })) as T;
  };

  return {
    ctx,
    sessions,
    desktopTabs,
    storageData,
    tools,
    instructions,
    instructionCalls,
    promptCalls,
    syntheticCalls,
    permissionAsserts,
    getFocusedTabID: () => focusedTabID,
    setFocusedTabID: (id: string | null) => {
      focusedTabID = id;
    },
    setConnected: (value: boolean) => {
      connected = value;
    },
    reloadTools: (nextTools?: ReadonlyArray<ToolInfo & { readonly id: string }>) => {
      applyTools(nextTools ?? buildBaseTools());
    },
    runPromptHooks: async (sessionID: string) => {
      for (const hook of promptHooks) await hook({ sessionID });
    },
    runForkHooks: async (sessionID: string) => {
      for (const hook of forkHooks) await hook({ sessionID });
    },
    runStepHooks: async (sessionID: string, first = true) => {
      const messages: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> = [];
      for (const hook of stepHooks) await hook({ sessionID, first, messages });
      return messages;
    },
    runExecuteBeforeHooks: async (tool: string, sessionID: string) => {
      for (const hook of executeBeforeHooks) await hook({ tool, sessionID });
    },
    runPermissionEvaluate: async (event: PermissionEvaluation) => {
      for (const hook of permissionEvalHooks) await hook(event);
    },
    emitSessionDeleted: async (sessionID: string) => {
      emitEvent("session.deleted", { sessionID });
      // Allow the async event loop to process the delivered event.
      await new Promise((resolve) => setTimeout(resolve, 15));
    },
    callTool,
    callRpc,
    cleanup,
  };
}
