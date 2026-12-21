import type { Rpc } from "@opencode/plugin/rpc";

import type { Quota, QuotaReadOutput } from "../src/rpc";

const QUOTA_RPC_ID: (typeof Quota)["id"] = "opencode-quota-monitor";

type QuotaRead = (typeof Quota)["methods"]["read"];

interface QuotaRpcBody {
  readonly output?: QuotaReadOutput;
  readonly type?: string;
  readonly message?: string;
}

export type QuotaReadResult =
  | { readonly ok: true; readonly output: QuotaReadOutput }
  | { readonly ok: false; readonly kind: "unsupported" }
  | { readonly ok: false; readonly kind: "error"; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isQuotaSnapshot(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (value.mode === "subscription") {
    return Array.isArray(value.windows) && value.windows.length > 0;
  }
  if (value.mode === "balance") {
    return Array.isArray(value.balances) && value.balances.length > 0;
  }
  return false;
}

function isQuotaReadOutput(value: unknown): value is QuotaReadOutput {
  if (!isRecord(value)) return false;
  const { quota, refreshAfterMs } = value;
  const validRefresh =
    refreshAfterMs === null ||
    (typeof refreshAfterMs === "number" && Number.isInteger(refreshAfterMs) && refreshAfterMs >= 1000);
  return isQuotaSnapshot(quota) && validRefresh;
}

function errorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string" && error.message !== "") {
    return error.message;
  }
  return String(error);
}

export async function rpcReadQuota(
  Server: ServerService,
  input: Rpc.Input<QuotaRead["input"]>,
  options: ServerRequestOptions,
): Promise<QuotaReadResult> {
  let res: ServerResponse<QuotaRpcBody>;
  try {
    res = await Server.RpcAsync<QuotaRpcBody, Rpc.Input<QuotaRead["input"]>>(QUOTA_RPC_ID, "read", input, options);
  } catch (error) {
    return { ok: false, kind: "error", error: errorMessage(error) };
  }

  if (!res.ok) {
    const body = isRecord(res.json) ? res.json : undefined;
    const type = typeof body?.type === "string" && body.type !== "" ? body.type : undefined;
    if (type === "rpc.unavailable" || type === "rpc.method_not_found") {
      return { ok: false, kind: "unsupported" };
    }
    const error =
      res.error ||
      (typeof body?.message === "string" && body.message !== "" ? body.message : undefined) ||
      (res.status ? `HTTP ${res.status}` : "Request failed");
    return { ok: false, kind: "error", error };
  }

  const body = res.json;
  if (!isRecord(body) || !isQuotaReadOutput(body.output)) {
    return { ok: false, kind: "error", error: "Invalid RPC response" };
  }
  return { ok: true, output: body.output };
}
