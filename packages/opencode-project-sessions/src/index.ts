import { Plugin } from "@opencode/plugin";

// The server part only declares the plugin id so the npm package name can differ.
export default Plugin.define({ id: "opencode-project-sessions", setup() {} });
