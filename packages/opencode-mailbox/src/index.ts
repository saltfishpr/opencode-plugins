import { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";

import { MailboxRpc } from "./rpc.js";
import { MailboxService } from "./service.js";
import { registerMailboxTools } from "./tools.js";

const PLUGIN_ID = "opencode-mailbox";
const MAILBOX_INSTRUCTION_KEY = "opencode-mailbox";
const stateKey = Symbol.for("opencode-mailbox/server-state/v2");

interface LocationRegistrations {
  readonly tool: Registration;
  readonly rpc: RpcRegistration<typeof MailboxRpc>;
  readonly forkHook: Registration;
}

interface SharedState {
  service: MailboxService;
  refs: number;
  registrations: Map<Plugin.Context, LocationRegistrations>;
}

const scope = globalThis as typeof globalThis & { [stateKey]?: SharedState };

function getState(): SharedState {
  const existing = scope[stateKey];
  if (existing !== undefined) return existing;
  const service = new MailboxService();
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

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const state = getState();
    state.refs += 1;
    let tool: Registration | undefined;
    let rpc: RpcRegistration<typeof MailboxRpc> | undefined;
    let forkHook: Registration | undefined;
    try {
      tool = await registerMailboxTools(ctx, state.service);
      // Remove inherited mailbox instruction on fork; forked sessions are not bound to the parent mailbox.
      forkHook = await ctx.session.hook("fork", async ({ sessionID }) => {
        await ctx.session.instructions.entry.remove({ sessionID, key: MAILBOX_INSTRUCTION_KEY }).catch(() => {});
      });
      rpc = await ctx.rpc.register(MailboxRpc, {
        reserveDelegation: async (input, callCtx) => {
          try {
            return await state.service.reserveDelegation(input, ctx);
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: errorMessage(error) });
          }
        },
        activateDelegation: async (input, callCtx) => {
          try {
            const mailbox = state.service.activateDelegation(input);
            return { address: mailbox.address };
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: errorMessage(error) });
          }
        },
        releaseDelegation: async (input, callCtx) => {
          try {
            return { released: state.service.releaseDelegation(input.reservationId) };
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: errorMessage(error) });
          }
        },
      });
      state.registrations.set(ctx, { tool, rpc, forkHook });
      return async () => {
        const current = state.registrations.get(ctx);
        if (current === undefined) return;
        state.registrations.delete(ctx);
        await current.tool.dispose().catch(() => {});
        await current.rpc.dispose().catch(() => {});
        await current.forkHook.dispose().catch(() => {});
        state.refs -= 1;
        if (state.refs <= 0) {
          if (scope[stateKey] === state) delete scope[stateKey];
          await state.service.close().catch(() => {});
        }
      };
    } catch (error) {
      await tool?.dispose().catch(() => {});
      await rpc?.dispose().catch(() => {});
      await forkHook?.dispose().catch(() => {});
      state.refs -= 1;
      if (state.refs <= 0) {
        if (scope[stateKey] === state) delete scope[stateKey];
        await state.service.close().catch(() => {});
      }
      throw error;
    }
  },
});
