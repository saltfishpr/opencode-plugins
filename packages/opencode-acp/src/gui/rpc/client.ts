import type { Rpc } from "@opencode/plugin/rpc";

import type { AcpRpc } from "../../rpc";

export const ACP_RPC_ID: (typeof AcpRpc)["id"] = "acp";

const RETRY_DELAYS_SECONDS = [0.5, 1, 2, 4] as const;

type AcpMethods = (typeof AcpRpc)["methods"];

export type AcpMethod = keyof AcpMethods & string;
export type AcpInput<M extends AcpMethod> = Rpc.Input<AcpMethods[M]["input"]>;
export type AcpOutput<M extends AcpMethod> = Rpc.Output<AcpMethods[M]["output"]>;

export interface RpcFailure {
  readonly ok: false;
  readonly status: number;
  readonly type?: string;
  readonly message: string;
}

export type RpcCallResult<T> = { readonly ok: true; readonly output: T } | RpcFailure;

export interface RpcCallOptions extends ServerRequestOptions {
  /** Optional cancellation check evaluated between retries. */
  readonly isCancelled?: () => boolean;
}

function toRequestOptions(options?: RpcCallOptions): ServerRequestOptions | undefined {
  if (options === undefined) return undefined;
  const req: ServerRequestOptions = {};
  if (options.server) req.server = options.server;
  if (options.directory) req.directory = options.directory;
  if (options.headers !== undefined) req.headers = options.headers;
  if (options.timeout !== undefined) req.timeout = options.timeout;
  return req;
}

/** Calls a single ACP server RPC method via `Server.RpcAsync("acp", ...)`. */
export async function callAcpRpc<M extends AcpMethod>(
  Server: ServerService,
  method: M,
  input: AcpInput<M>,
  options?: RpcCallOptions,
): Promise<RpcCallResult<AcpOutput<M>>> {
  let res: ServerResponse;
  try {
    res = await Server.RpcAsync(ACP_RPC_ID, method, input, toRequestOptions(options));
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (!res.ok) {
    const body = res.json as { type?: string; message?: string } | undefined;
    const type = typeof body?.type === "string" && body.type !== "" ? body.type : undefined;
    const message =
      (typeof res.error === "string" && res.error !== "" ? res.error : undefined) ??
      (typeof body?.message === "string" && body.message !== "" ? body.message : undefined) ??
      `HTTP ${res.status}`;
    return type !== undefined
      ? { ok: false, status: res.status, type, message }
      : { ok: false, status: res.status, message };
  }

  const body = res.json as { output: AcpOutput<M> } | undefined;
  if (body === undefined) {
    return { ok: false, status: res.status, message: "Invalid RPC response" };
  }
  return { ok: true, output: body.output };
}

/**
 * Retries a read-only ACP RPC while its location finishes registering plugins.
 * Never use for mutations: `rpc.unavailable` can also occur mid-request.
 */
export async function callAcpRpcWithRetry<M extends AcpMethod>(
  Server: ServerService,
  method: M,
  input: AcpInput<M>,
  options?: RpcCallOptions,
): Promise<RpcCallResult<AcpOutput<M>>> {
  for (let attempt = 0; ; attempt += 1) {
    if (options?.isCancelled?.() === true) {
      return { ok: false, status: 0, message: "Cancelled" };
    }
    const result = await callAcpRpc(Server, method, input, options);
    if (result.ok || result.type !== "rpc.unavailable") {
      return result;
    }
    const delay = RETRY_DELAYS_SECONDS[attempt];
    if (delay === undefined) {
      return result;
    }
    await task.wait(delay);
  }
}

export const rpcGetSettings = (Server: ServerService, options?: RpcCallOptions) =>
  callAcpRpcWithRetry(Server, "getSettings", {}, { timeout: 10, ...options });

export const rpcSaveAgent = (Server: ServerService, input: AcpInput<"saveAgent">, options?: RpcCallOptions) =>
  callAcpRpc(Server, "saveAgent", input, { timeout: 15, ...options });

export const rpcRemoveAgent = (Server: ServerService, input: AcpInput<"removeAgent">, options?: RpcCallOptions) =>
  callAcpRpc(Server, "removeAgent", input, { timeout: 15, ...options });

export const rpcSetEnabled = (Server: ServerService, input: AcpInput<"setEnabled">, options?: RpcCallOptions) =>
  callAcpRpc(Server, "setEnabled", input, { timeout: 15, ...options });

export const rpcSetLogLevel = (Server: ServerService, input: AcpInput<"setLogLevel">, options?: RpcCallOptions) =>
  callAcpRpc(Server, "setLogLevel", input, { timeout: 15, ...options });

export const rpcProbeAgent = (Server: ServerService, input: AcpInput<"probeAgent">, options?: RpcCallOptions) =>
  callAcpRpcWithRetry(Server, "probeAgent", input, { timeout: 55, ...options });

export const rpcListTasks = (Server: ServerService, input: AcpInput<"listTasks">, options?: RpcCallOptions) =>
  callAcpRpcWithRetry(Server, "listTasks", input, { timeout: 15, ...options });

export const rpcGetTaskTimeline = (
  Server: ServerService,
  input: AcpInput<"getTaskTimeline">,
  options?: RpcCallOptions,
) => callAcpRpcWithRetry(Server, "getTaskTimeline", input, { timeout: 30, ...options });

export const rpcStopTask = (Server: ServerService, input: AcpInput<"stopTask">, options?: RpcCallOptions) =>
  callAcpRpc(Server, "stopTask", input, { timeout: 15, ...options });
