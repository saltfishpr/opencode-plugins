import type { PLUGIN_ID, PredictRpc, SuggestNextInput, SuggestNextOutput } from "../src/rpc";

const pluginId: typeof PLUGIN_ID = "opencode-predict";
const method: keyof typeof PredictRpc.methods = "suggestNext";

export async function suggestNext(
  Server: ServerService,
  input: SuggestNextInput,
  options: Pick<ServerRequestOptions, "server" | "directory">,
): Promise<{ ok: true; output: SuggestNextOutput } | { ok: false }> {
  try {
    const response = await Server.RpcAsync<{ output?: SuggestNextOutput }, SuggestNextInput>(pluginId, method, input, {
      ...options,
      timeout: 15,
    });
    const output = response.json?.output;
    if (response.ok && output && (output.suggestion === null || typeof output.suggestion === "string")) {
      return { ok: true, output };
    }
  } catch {
    // Predictions are optional when the server is unavailable.
  }
  return { ok: false };
}
