import {
  diagnosticLine,
  OPENUI_PLUGIN_ID,
  OPENUI_PROFILE,
  OPENUI_PROTOCOL_VERSION,
  type EvaluateRequest,
  type EvaluateResponse,
} from "../shared/display";
import { isEvaluateResponse } from "../shared/display-guard";
import { isRecord } from "../shared/guards";

export async function evaluate(
  server: ServerService,
  target: { server: string; directory: string },
  input: EvaluateRequest,
): Promise<EvaluateResponse> {
  const failure = (code: string, detail?: string): EvaluateResponse => ({
    v: OPENUI_PROTOCOL_VERSION,
    profile: OPENUI_PROFILE,
    ok: false,
    code,
    detail: detail && diagnosticLine(detail),
  });
  try {
    const response = await server.RpcAsync<{ output?: unknown; message?: unknown; error?: unknown; type?: string }>(
      OPENUI_PLUGIN_ID,
      "evaluate",
      input,
      { ...target, timeout: 15 },
    );
    if (!response.ok) {
      const error = response.json?.error;
      const message = (isRecord(error) ? error.message : error) ?? response.json?.message;
      const detail = typeof message === "string" ? message : response.error || `HTTP ${response.status}`;
      if (response.status === 401) return failure("rpc_unauthorized", detail);
      if (response.status === 403) return failure("rpc_permission", detail);
      if (
        response.status === 400 &&
        response.json?.type === "rpc.invalid_input" &&
        (/^Invalid RPC input:\s*(?:v|profile)\b/i.test(detail) ||
          /^Invalid input: expected (?:\d+|"chat-[^"]+")$/.test(detail))
      )
        return failure("rpc_protocol", detail);
      if (response.json?.type === "rpc.method_not_found") return failure("rpc_protocol", detail);
      if (response.status === 404 || response.json?.type === "rpc.unavailable") return failure("rpc_missing", detail);
      return failure(response.status === 0 ? "rpc_network" : "rpc_error", detail);
    }
    const output = response.json?.output;
    return isEvaluateResponse(output) ? output : failure("rpc_protocol");
  } catch (error) {
    const message = isRecord(error) && typeof error.message === "string" ? error.message : String(error);
    return failure(/server-rpc|permission denied/i.test(message) ? "rpc_permission" : "rpc_network", message);
  }
}
