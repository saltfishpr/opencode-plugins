import type { Rpc } from "@opencode/plugin/rpc";

import type { AutoArchiveRpc } from "../rpc";

const AUTO_ARCHIVE_RPC_ID: (typeof AutoArchiveRpc)["id"] = "opencode-auto-archive";

type AutoArchiveMethods = (typeof AutoArchiveRpc)["methods"];
type AutoArchiveOutput<M extends keyof AutoArchiveMethods> = Rpc.Output<AutoArchiveMethods[M]["output"]>;

export class RpcError extends Error {
  constructor(
    message: string,
    readonly type?: string,
  ) {
    super(message);
  }
}

export async function callAutoArchiveRpc<M extends keyof AutoArchiveMethods>(
  Server: ServerService,
  method: M,
  input: Rpc.Input<AutoArchiveMethods[M]["input"]>,
  serverKey: string,
  timeoutSeconds: number,
): Promise<AutoArchiveOutput<M>> {
  const res = await Server.RpcAsync(AUTO_ARCHIVE_RPC_ID, method, input, {
    server: serverKey,
    timeout: timeoutSeconds,
  });
  if (res.ok) {
    const body = res.json as { output?: AutoArchiveOutput<M> } | undefined;
    if (body?.output !== undefined) return body.output;
    throw new Error("Invalid RPC response");
  }
  const body = res.json as { type?: string; message?: string } | undefined;
  throw new RpcError(res.error || body?.message || `HTTP ${res.status}`, body?.type);
}
