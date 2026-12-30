import { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";

import { errorMessage, toMailboxErrorCode } from "./errors.js";
import { MailboxRpc } from "./rpc.js";
import { MailboxService } from "./service.js";
import { registerMailboxTools } from "./tools.js";

const PLUGIN_ID = "opencode-mailbox";
const MAILBOX_INSTRUCTION_KEY = "opencode-mailbox";
const stateKey = Symbol.for("opencode-mailbox/server-state/v3");

interface LocationRegistrations {
  readonly tool: Registration;
  readonly rpc: RpcRegistration<typeof MailboxRpc>;
  readonly forkHook: Registration;
  readonly stepHook: Registration;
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

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const state = getState();
    state.refs += 1;
    let tool: Registration | undefined;
    let rpc: RpcRegistration<typeof MailboxRpc> | undefined;
    let forkHook: Registration | undefined;
    let stepHook: Registration | undefined;
    const disposeLocation = async (registrations: Partial<LocationRegistrations>): Promise<void> => {
      await registrations.tool?.dispose().catch(() => {});
      await registrations.rpc?.dispose().catch(() => {});
      await registrations.forkHook?.dispose().catch(() => {});
      await registrations.stepHook?.dispose().catch(() => {});
      state.refs -= 1;
      if (state.refs <= 0) {
        if (scope[stateKey] === state) delete scope[stateKey];
        await state.service.close().catch(() => {});
      }
    };
    try {
      tool = await registerMailboxTools(ctx, state.service);
      // Remove inherited mailbox instruction on fork; forked sessions are not bound to the parent mailbox.
      forkHook = await ctx.session.hook("fork", async ({ sessionID }) => {
        await ctx.session.instructions.entry.remove({ sessionID, key: MAILBOX_INSTRUCTION_KEY }).catch(() => {});
      });
      stepHook = await ctx.session.hook("experimental.step", ({ sessionID, messages }) => {
        try {
          const reminder = state.service.takeReminder(sessionID);
          if (reminder) messages.push({ text: reminder, metadata: { source: "mailbox" } });
        } catch {
          // A mailbox lookup failure must not block model requests.
        }
      });
      rpc = await ctx.rpc.register(MailboxRpc, {
        reserveSession: async (input, callCtx) => {
          try {
            return await state.service.reserveSession(input, ctx);
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: toMailboxErrorCode(error) });
          }
        },
        activateSession: async (input, callCtx) => {
          try {
            return state.service.activateSession(input);
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: toMailboxErrorCode(error) });
          }
        },
        reserveMcp: async (input, callCtx) => {
          try {
            return await state.service.reserveMcp(input, ctx);
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: toMailboxErrorCode(error) });
          }
        },
        activateMcp: async (input, callCtx) => {
          try {
            return state.service.activateMcp(input);
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: toMailboxErrorCode(error) });
          }
        },
        releaseMailbox: async (input, callCtx) => {
          try {
            return { released: state.service.releaseMailbox(input.mailboxId) };
          } catch (error) {
            return callCtx.error("mailbox", errorMessage(error), { code: toMailboxErrorCode(error) });
          }
        },
      });
      state.registrations.set(ctx, { tool, rpc, forkHook, stepHook });
      return async () => {
        const current = state.registrations.get(ctx);
        if (current === undefined) return;
        state.registrations.delete(ctx);
        await disposeLocation(current);
      };
    } catch (error) {
      await disposeLocation({ tool, rpc, forkHook, stepHook });
      throw error;
    }
  },
});
