import { Plugin } from "@opencode/plugin";

import { PLUGIN_ID, PredictRpc } from "./rpc";
import { suggestNext } from "./suggest";

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const enabled = ctx.options.enabled !== false;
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
      await registration.dispose();
    };
  },
});
