import { Plugin } from "@opencode/plugin";

import { cache } from "./cache";
import { findProvider, resolveUsageRequest } from "./providers";
import { Quota } from "./rpc";

const USER_AGENT = "opencode-quota-monitor";

export default Plugin.define({
  id: "opencode-quota-monitor",
  async setup(ctx) {
    const registration = await ctx.rpc.register(Quota, {
      async read(input, { error }) {
        const { providerID } = input;
        const provider = findProvider(providerID);
        if (!provider) return { quota: null, refreshAfterMs: null };

        try {
          const connection = await ctx.integration.connection.active(provider.integrationID ?? providerID);
          if (!connection) {
            cache.clear(provider.id);
            return { quota: null, refreshAfterMs: null };
          }
          const identity = connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`;
          const result = await cache.read(provider.id, identity, async () => {
            const credential = await ctx.integration.connection.resolve(connection);
            const request = credential && resolveUsageRequest(provider, credential);
            if (!request) return { status: "empty", retry: false };

            try {
              const response = await fetch(request.url, {
                headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...request.headers },
                redirect: "error",
                // Other locations can still be waiting after this RPC is cancelled.
                signal: AbortSignal.timeout(15000),
              });
              if (!response.ok) return { status: "error", reason: "http", message: `HTTP ${response.status}` };
              const quota = request.parse(await response.json());
              if (!quota) return { status: "empty", retry: true };
              return { status: "snapshot", snapshot: { ...quota, updatedAt: Date.now() } };
            } catch (cause) {
              return { status: "error", reason: isTimeout(cause) ? "timeout" : "network", message: message(cause) };
            }
          });
          switch (result.status) {
            case "snapshot":
              return { quota: result.snapshot, refreshAfterMs: result.refreshAfterMs };
            case "empty":
              return { quota: null, refreshAfterMs: result.refreshAfterMs };
            case "error":
              return error("unavailable", result.message, { reason: result.reason });
          }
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
