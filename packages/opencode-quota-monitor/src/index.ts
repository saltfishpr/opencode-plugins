import { Plugin } from "@opencode/plugin";

import { cache } from "./cache";
import { providers } from "./providers";
import { Quota } from "./rpc";

const USER_AGENT = "opencode-quota-monitor";

export default Plugin.define({
  id: "opencode-quota-monitor",
  async setup(ctx) {
    const registration = await ctx.rpc.register(Quota, {
      async read(input, { error }) {
        const { providerID } = input;
        const provider = providers.find((item) => item.id === providerID);
        if (!provider) return null;

        try {
          const connection = await ctx.integration.connection.active(provider.integrationID ?? providerID);
          if (!connection) {
            cache.clear(providerID);
            return null;
          }
          const identity = connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`;
          const result = await cache.read(providerID, identity, async () => {
            const credential = await ctx.integration.connection.resolve(connection);
            const request = credential && provider.request(credential);
            if (!request || !credential) return null;

            try {
              const response = await fetch(request.url, {
                headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...request.headers },
                redirect: "error",
                // Other locations can still be waiting after this RPC is cancelled.
                signal: AbortSignal.timeout(15000),
              });
              if (!response.ok) return { reason: "http", message: `HTTP ${response.status}` };
              const quota = request.parse(await response.json());
              if (!quota || (quota.mode === "balance" && credential.type !== "key")) return null;
              return { ...quota, updatedAt: Date.now() };
            } catch (cause) {
              return { reason: isTimeout(cause) ? "timeout" : "network", message: message(cause) };
            }
          });
          if (result && "reason" in result) return error("unavailable", result.message, { reason: result.reason });
          return result;
        } catch (cause) {
          return error("unavailable", message(cause), { reason: "credential" });
        }
      },
    });
    return () => registration.dispose();
  },
});

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

function isTimeout(cause: unknown) {
  return cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
}
