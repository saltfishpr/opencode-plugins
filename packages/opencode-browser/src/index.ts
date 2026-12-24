import { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { Error as ToolError } from "@opencode/plugin/promise/tool";

import { BrowserRpc } from "./rpc.js";
import { BrowserService } from "./service.js";

const PLUGIN_ID = "opencode-browser";
const stateKey = Symbol.for("opencode-browser/server-state/v1");

interface LocationRegistrations {
  readonly disposables: Registration[];
  readonly rpc?: RpcRegistration<typeof BrowserRpc>;
  readonly stopEvents: () => Promise<void>;
}

interface SharedState {
  readonly service: BrowserService;
  refs: number;
  readonly registrations: Map<Plugin.Context, LocationRegistrations>;
}

const scope = globalThis as typeof globalThis & { [stateKey]?: SharedState };

function getState(): SharedState {
  const existing = scope[stateKey];
  if (existing !== undefined) return existing;
  const service = new BrowserService();
  const state: SharedState = { service, refs: 0, registrations: new Map() };
  scope[stateKey] = state;
  return state;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function startSessionDeletedWatcher(ctx: Plugin.Context, service: BrowserService): () => Promise<void> {
  const stream = ctx.event.subscribe({ types: ["session.deleted"] });
  const iterator = stream[Symbol.asyncIterator]();
  let stopped = false;

  const loop = (async () => {
    try {
      while (!stopped) {
        const next = await iterator.next();
        if (next.done || stopped) break;
        const event = next.value;
        if (event.type === "session.deleted") {
          await service.handleSessionDeleted(ctx, String(event.data.sessionID)).catch(() => {});
        }
      }
    } catch {
      // Subscription closed during shutdown or reload.
    }
  })();

  return async () => {
    stopped = true;
    await iterator.return?.().catch(() => {});
    await loop.catch(() => {});
  };
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const state = getState();
    state.refs += 1;
    const disposables: Registration[] = [];
    let rpc: RpcRegistration<typeof BrowserRpc> | undefined;
    let stopEvents: (() => Promise<void>) | undefined;

    const cleanup = async () => {
      state.registrations.delete(ctx);
      await stopEvents?.().catch(() => {});
      await rpc?.dispose().catch(() => {});
      for (const reg of disposables.reverse()) {
        await reg.dispose().catch(() => {});
      }
      state.service.unregisterLocation(ctx);
      state.refs -= 1;
      if (state.refs <= 0) {
        if (scope[stateKey] === state) delete scope[stateKey];
        await state.service.close().catch(() => {});
      }
    };

    try {
      state.service.registerLocation(ctx);

      const toolTransform = await ctx.tool.transform((editor) => {
        state.service.resetOriginalTools(ctx);
        for (const tool of editor.list()) {
          if (!state.service.captureOriginalTool(ctx, tool.id, tool, tool.execute)) {
            continue;
          }
          const capturedId = tool.id;
          editor.update(capturedId, (draft) => {
            draft.execute = (input, toolCtx) => state.service.executeForNative(ctx, capturedId, input, toolCtx);
          });
        }
      });
      disposables.push(toolTransform);

      const promptHook = await ctx.session.hook("prompt", async (event) => {
        await state.service.syncChildPromptPermissions(ctx, String(event.sessionID));
      });
      disposables.push(promptHook);

      const forkHook = await ctx.session.hook("fork", async (event) => {
        await state.service.clearForkedNotification(ctx, String(event.sessionID));
      });
      disposables.push(forkHook);

      const executeBeforeHook = await ctx.tool.hook("execute.before", async (event) => {
        if (!/^rune_browser_/.test(event.tool)) return;
        const session = await ctx.session.get({ sessionID: String(event.sessionID) }).catch(() => undefined);
        if (session?.parentID !== undefined) {
          throw new ToolError({
            message:
              "Legacy rune_browser_* tools are disabled in subagent sessions. Use the built-in browser tools (browser.tabs.open, browser.snapshot, etc.) instead.",
          });
        }
      });
      disposables.push(executeBeforeHook);

      const permissionHook = await ctx.permission.hook("evaluate", (event) => {
        state.service.handlePermissionEvaluate(ctx, event);
      });
      disposables.push(permissionHook);

      stopEvents = startSessionDeletedWatcher(ctx, state.service);

      rpc = await ctx.rpc.register(BrowserRpc, {
        reserveDelegation: async (input, callCtx) => {
          try {
            return await state.service.reserveDelegation(ctx, input);
          } catch (error) {
            return callCtx.error("browser", errorMessage(error), { code: errorMessage(error) });
          }
        },
        activateDelegation: async (input, callCtx) => {
          try {
            return state.service.activateDelegation(input);
          } catch (error) {
            return callCtx.error("browser", errorMessage(error), { code: errorMessage(error) });
          }
        },
        releaseDelegation: async (input, callCtx) => {
          try {
            return state.service.releaseDelegation(input);
          } catch (error) {
            return callCtx.error("browser", errorMessage(error), { code: errorMessage(error) });
          }
        },
      });

      state.registrations.set(ctx, { disposables, rpc, stopEvents });
      return cleanup;
    } catch (error) {
      await cleanup();
      throw error;
    }
  },
});

export { BrowserRpc } from "./rpc.js";
export { BrowserService } from "./service.js";
export { BrowserStore, type StoredTabRecord, type AcpDelegation, type AcpReservationState } from "./store.js";
export { BrowserNotifier, SUBAGENT_TABS_INSTRUCTION_KEY } from "./notifier.js";
export { READ_ONLY_TOOLS, effectSchemaToMcpJsonSchema, decodeToolInput } from "./schema.js";
export { startBrowserMcpServer, formatMcpToolResult, UnknownBrowserMcpToolError } from "./mcp.js";
