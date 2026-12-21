import type { Rpc } from "@opencode/plugin/rpc";

import type { PstackRpc } from "../src/rpc";

export const PSTACK_RPC_ID: (typeof PstackRpc)["id"] = "opencode-pstack";

type PstackMethods = (typeof PstackRpc)["methods"];
export type PstackMethod = keyof PstackMethods;
export type PstackInput<M extends PstackMethod> = Rpc.Input<PstackMethods[M]["input"]>;
export type PstackOutput<M extends PstackMethod> = Rpc.Output<PstackMethods[M]["output"]>;

interface PstackRpcBody<M extends PstackMethod> {
  readonly output?: PstackOutput<M>;
  readonly type?: string;
  readonly message?: string;
}

export interface RpcFailure {
  readonly status: number;
  readonly type?: string;
  readonly message?: string;
}

export type RpcResult<T> =
  { readonly ok: true; readonly output: T } | { readonly ok: false; readonly error: RpcFailure };

export async function callPstackRpc<M extends PstackMethod>(
  serverService: ServerService,
  serverKey: string,
  method: M,
  input: PstackInput<M>,
  timeoutSeconds: number,
): Promise<RpcResult<PstackOutput<M>>> {
  let res: ServerResponse<PstackRpcBody<M>>;
  try {
    res = await serverService.RpcAsync<PstackRpcBody<M>, PstackInput<M>>(PSTACK_RPC_ID, method, input, {
      server: serverKey,
      timeout: timeoutSeconds,
    });
  } catch (error) {
    return {
      ok: false,
      error: { status: 0, message: error instanceof Error ? error.message : String(error) },
    };
  }
  if (res.ok) {
    const body = res.json;
    if (body?.output === undefined) {
      return { ok: false, error: { status: res.status, message: "Invalid RPC response payload" } };
    }
    return { ok: true, output: body.output };
  }
  const body = res.json;
  const type = typeof body?.type === "string" && body.type !== "" ? body.type : undefined;
  const message =
    (typeof body?.message === "string" && body.message !== "" ? body.message : undefined) ??
    (typeof res.error === "string" && res.error !== "" ? res.error : undefined);
  return {
    ok: false,
    error: {
      status: res.status,
      ...(type !== undefined ? { type } : {}),
      ...(message !== undefined ? { message } : {}),
    },
  };
}
