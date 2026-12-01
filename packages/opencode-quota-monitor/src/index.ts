import { Plugin, type Credential } from "@opencode/plugin";
import { providers } from "./providers";
import { Quota } from "./rpc";
import type { QuotaSnapshot, UsageRequest } from "./types";

const USER_AGENT = "opencode-quota-monitor";

export default Plugin.define({
  id: "opencode-quota-monitor",
  async setup(ctx) {
    const registration = await ctx.rpc.register(Quota, {
      async read(input, { signal, error }) {
        const { providerID } = input as { providerID: string };
        const provider = providers.find((item) => item.id === providerID);
        if (!provider) return null;

        let request: UsageRequest | undefined;
        let credential: Credential.Value | undefined;
        try {
          const connection = await ctx.integration.connection.active(provider.integrationID ?? providerID);
          credential = connection && (await ctx.integration.connection.resolve(connection));
          request = credential && provider.request(credential);
        } catch (cause) {
          return error("unavailable", message(cause), { reason: "credential" });
        }
        // Missing credentials and unsupported billing modes are not failures: there is simply no data to show.
        if (!request || !credential) return null;

        try {
          const response = await fetch(request.url, {
            headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...request.headers },
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
          });
          if (!response.ok) return error("unavailable", `HTTP ${response.status}`, { reason: "http" });
          const quota = request.parse(await response.json());
          if (!quota || (quota.mode === "balance" && credential.type !== "key")) return null;
          return { ...quota, updatedAt: Date.now() };
        } catch (cause) {
          return error("unavailable", message(cause), { reason: isTimeout(cause) ? "timeout" : "network" });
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
