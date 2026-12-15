import { Plugin } from "@opencode/plugin";

import { PLUGIN_ID } from "./config.js";
import { PstackLocation } from "./location.js";
import { PstackServer } from "./server.js";

// Bumped when the shared state changes shape: a module copy reloaded mid-process
// must not read an object the previous shape left on `globalThis`.
const stateKey = Symbol.for("opencode-pstack/server-state/v1");

// OpenCode can evaluate a separate copy of the plugin module for each location.
const scope = globalThis as typeof globalThis & { [stateKey]?: PstackServer };
const server = (scope[stateKey] ??= new PstackServer());

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const location = await PstackLocation.open(server, ctx);
    return () => location.dispose();
  },
});
