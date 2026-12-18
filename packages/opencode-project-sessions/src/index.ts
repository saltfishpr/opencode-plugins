import { Plugin } from "@opencode/plugin";

// GUI migration to OpenCode v2.6.0 Psychoscript is paused while evaluating native session navigation;
// legacy GUI sources remain in src/ for reference.
// The server part only declares the plugin id so the npm package name can differ.
export default Plugin.define({ id: "opencode-project-sessions", setup() {} });
