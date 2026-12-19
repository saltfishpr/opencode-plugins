import type { Rpc } from "@opencode/plugin/rpc";

import type { Quota } from "../src/rpc";

const QUOTA_RPC_ID: (typeof Quota)["id"] = "opencode-quota-monitor";

type QuotaRead = (typeof Quota)["methods"]["read"];
type QuotaReadOutput = Rpc.Output<QuotaRead["output"]>;

export type QuotaReadResult =
  | { readonly ok: true; readonly output: QuotaReadOutput }
  | { readonly ok: false; readonly error: string; readonly type?: string };

export async function rpcReadQuota(
  Server: ServerService,
  input: Rpc.Input<QuotaRead["input"]>,
  options: ServerRequestOptions,
): Promise<QuotaReadResult> {
  const res = await Server.RpcAsync(QUOTA_RPC_ID, "read", input, options);
  if (!res.ok) {
    const body = res.json as { message?: string; type?: string } | undefined;
    const error =
      res.error ||
      (typeof body?.message === "string" && body.message !== "" ? body.message : undefined) ||
      (res.status ? `HTTP ${res.status}` : "Request failed");
    return { ok: false, error, type: body?.type };
  }
  const body = res.json as { output?: QuotaReadOutput } | undefined;
  return { ok: true, output: body?.output ?? null };
}
