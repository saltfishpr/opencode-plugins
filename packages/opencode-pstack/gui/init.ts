import { createServerSelection } from "@saltfishpr/opencode-shared-gui";

import { registerPstackSettings } from "./settings";
import { createPstackState } from "./state";

const plugin = require("@opencode/plugin");

export default plugin.defineWindow((ctx) => {
  const servers = createServerSelection(ctx);
  const state = createPstackState(ctx, servers);
  registerPstackSettings(ctx, servers, state);
});
