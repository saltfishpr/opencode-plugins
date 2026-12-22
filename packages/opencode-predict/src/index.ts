import { Plugin } from "@opencode/plugin";

import { PLUGIN_ID, PredictRpc } from "./rpc";
import { isPredictionRequest, suggestNext } from "./suggest";

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const enabled = ctx.options.enabled !== false;
    const hook = await ctx.session.hook("generate", (event) => {
      if (!isPredictionRequest(event.sessionID)) return;
      // Predictions only need the compact prompt, without the full session history or tools.
      event.messages = event.messages.slice(-1);
      event.tools = {};
      event.system = [];
    });
    const registration = await ctx.rpc.register(PredictRpc, {
      async suggestNext(input, { signal }) {
        if (!enabled) return { suggestion: null };
        try {
          return { suggestion: await suggestNext(ctx, input, signal) };
        } catch {
          return { suggestion: null };
        }
      },
    });
    return async () => {
      try {
        await registration.dispose();
      } finally {
        await hook.dispose();
      }
    };
  },
});
