import { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { SwarmRuntime } from "./runtime.js";
import { registerSwarmToolsAndCommands } from "./tools.js";

const sharedRuntime = new SwarmRuntime();

async function disposeAll(registrations: readonly Registration[]): Promise<void> {
  const errors: unknown[] = [];
  for (const registration of registrations) {
    try {
      await registration.dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `Could not dispose swarm registrations: ${errors.map(String).join(", ")}`);
  }
}

export default Plugin.define({
  id: "saltfishpr.opencode-swarm",
  async setup(ctx) {
    const registrations: Registration[] = [];
    let acquired = false;

    try {
      await sharedRuntime.acquire(ctx);
      acquired = true;
      registrations.push(...(await registerSwarmToolsAndCommands(ctx, sharedRuntime)));
      registrations.push(
        await ctx.session.hook("context", (event) => {
          sharedRuntime.handleContextHook(event);
        }),
      );
      registrations.push(
        await ctx.session.hook("experimental.idle", (event) => sharedRuntime.handleIdleHook(ctx, event)),
      );
      registrations.push(
        await ctx.session.hook("fork", ({ sessionID }) => sharedRuntime.handleForkHook(ctx, sessionID)),
      );
    } catch (error) {
      await disposeAll(registrations).catch(() => {});
      if (acquired) {
        await sharedRuntime.release(ctx).catch(() => {});
      }
      throw error;
    }

    return async () => {
      try {
        await disposeAll(registrations);
      } finally {
        await sharedRuntime.release(ctx);
      }
    };
  },
});
