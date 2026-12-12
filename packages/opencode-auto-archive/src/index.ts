import { Plugin } from "@opencode/plugin";

import { PLUGIN_ID } from "./config.js";
import { AutoArchiveRpc } from "./rpc.js";
import { AutoArchiveServer } from "./server.js";

// Bumped when the shared state changes shape: a module copy reloaded mid-process
// must not read an object the previous shape left on `globalThis`.
const stateKey = Symbol.for("opencode-auto-archive/server-state/v1");

// OpenCode can evaluate a separate copy of the plugin module for each location.
const scope = globalThis as typeof globalThis & { [stateKey]?: AutoArchiveServer };
const server = (scope[stateKey] ??= new AutoArchiveServer());

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    await server.acquire(ctx);
    const registration = await ctx.rpc.register(AutoArchiveRpc, {
      getSettings: () => server.settings(ctx),
      updateSettings: ({ revision, enabled, idleDays }) => server.updateSettings(ctx, revision, enabled, idleDays),
      preview: (_input, callCtx) => server.preview(ctx, callCtx.signal),
      runNow: (_input, callCtx) => server.runNow(ctx, callCtx.signal),
    });
    return async () => {
      await registration.dispose();
      await server.release(ctx);
    };
  },
});
