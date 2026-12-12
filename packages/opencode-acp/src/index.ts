import { Plugin } from "@opencode/plugin";

import { PLUGIN_ID } from "./config.js";
import { AcpLocation } from "./location.js";
import { AcpServer } from "./server.js";

// Bumped when the shared state changes shape: a module copy reloaded mid-process
// must not read an object the previous shape left on `globalThis`.
const stateKey = Symbol.for("opencode-acp/server-state/v8");

// OpenCode can evaluate a separate copy of the plugin module for each location.
const scope = globalThis as typeof globalThis & { [stateKey]?: AcpServer };
const server = (scope[stateKey] ??= new AcpServer());

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const location = await AcpLocation.open(server, ctx);
    return () => location.dispose();
  },
});
