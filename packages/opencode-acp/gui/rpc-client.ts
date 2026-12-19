import type { Rpc } from "@opencode/plugin/rpc";

import type { AcpRpc } from "../src/rpc";

export const ACP_RPC_ID: (typeof AcpRpc)["id"] = "acp";

const RETRY_DELAYS_SECONDS = [0.5, 1, 2, 4] as const;

type AcpMethods = (typeof AcpRpc)["methods"];
type AcpEvents = (typeof AcpRpc)["events"];
type AcpEventData<K extends keyof AcpEvents> = Rpc.Output<AcpEvents[K]["schema"]>;

export type AcpMethod = keyof AcpMethods & string;
export type AcpInput<M extends AcpMethod> = Rpc.Input<AcpMethods[M]["input"]>;
export type AcpOutput<M extends AcpMethod> = Rpc.Output<AcpMethods[M]["output"]>;

interface MethodPolicy {
  readonly timeout: number;
  readonly retry: boolean;
}

// Only read-only methods retry on `rpc.unavailable`: mutations may have already executed mid-request.
const METHOD_POLICY: Record<AcpMethod, MethodPolicy> = {
  getSettings: { timeout: 10, retry: true },
  probeAgent: { timeout: 55, retry: true },
  listTasks: { timeout: 15, retry: true },
  getTaskTimeline: { timeout: 30, retry: true },
  saveAgent: { timeout: 15, retry: false },
  removeAgent: { timeout: 15, retry: false },
  setEnabled: { timeout: 15, retry: false },
  setLogLevel: { timeout: 15, retry: false },
  stopTask: { timeout: 15, retry: false },
};

export interface RpcFailure {
  readonly ok: false;
  readonly status: number;
  readonly type?: string;
  readonly message: string;
}

export type RpcCallResult<T> = { readonly ok: true; readonly output: T } | RpcFailure;

export interface RpcCallOptions extends ServerRequestOptions {
  /** Optional cancellation check evaluated before each attempt and between retries. */
  readonly isCancelled?: () => boolean;
}

function buildRequestOptions(timeout: number, options?: RpcCallOptions): ServerRequestOptions {
  const req: ServerRequestOptions = { timeout: options?.timeout ?? timeout };
  if (options?.server) req.server = options.server;
  if (options?.directory) req.directory = options.directory;
  if (options?.headers !== undefined) req.headers = options.headers;
  return req;
}

/** Calls an ACP server RPC method with per-method timeout and read-only `rpc.unavailable` backoff retry. */
export async function callAcpRpc<M extends AcpMethod>(
  Server: ServerService,
  method: M,
  input: AcpInput<M>,
  options?: RpcCallOptions,
): Promise<RpcCallResult<AcpOutput<M>>> {
  const policy = METHOD_POLICY[method];
  const req = buildRequestOptions(policy.timeout, options);

  for (let attempt = 0; ; attempt += 1) {
    if (options?.isCancelled?.() === true) {
      return { ok: false, status: 0, message: "Cancelled" };
    }

    let res: ServerResponse;
    try {
      res = await Server.RpcAsync(ACP_RPC_ID, method, input, req);
    } catch (error) {
      return {
        ok: false,
        status: 0,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (res.ok) {
      const body = res.json as { output: AcpOutput<M> } | undefined;
      if (body === undefined) {
        return { ok: false, status: res.status, message: "Invalid RPC response" };
      }
      return { ok: true, output: body.output };
    }

    const body = res.json as { type?: string; message?: string } | undefined;
    const type = typeof body?.type === "string" && body.type !== "" ? body.type : undefined;
    const message =
      (typeof res.error === "string" && res.error !== "" ? res.error : undefined) ??
      (typeof body?.message === "string" && body.message !== "" ? body.message : undefined) ??
      `HTTP ${res.status}`;
    const failure: RpcFailure =
      type !== undefined
        ? { ok: false, status: res.status, type, message }
        : { ok: false, status: res.status, message };

    if (!policy.retry || type !== "rpc.unavailable") return failure;
    const delay = RETRY_DELAYS_SECONDS[attempt];
    if (delay === undefined) return failure;
    await task.wait(delay);
  }
}

export type ParsedAcpEvent =
  | { readonly type: "taskUpdated"; readonly data: AcpEventData<"taskUpdated">; readonly directory?: string }
  | { readonly type: "taskRemoved"; readonly data: AcpEventData<"taskRemoved">; readonly directory?: string }
  | { readonly type: "timelinePatch"; readonly data: AcpEventData<"timelinePatch">; readonly directory?: string };

/** Narrows an `rpc.acp.*` `ServerEvent` into a strongly-typed discriminated union. */
export function parseAcpEvent(event: ServerEvent): ParsedAcpEvent | undefined {
  if (typeof event.data !== "object" || event.data === null || Array.isArray(event.data)) {
    return undefined;
  }
  const raw = event.data as { readonly eventLocation?: { readonly directory?: string } };
  const locationDir =
    typeof raw.eventLocation?.directory === "string" && raw.eventLocation.directory !== ""
      ? raw.eventLocation.directory
      : undefined;
  const directory = typeof event.directory === "string" && event.directory !== "" ? event.directory : locationDir;

  if (event.type === "rpc.acp.taskUpdated") {
    return { type: "taskUpdated", data: event.data as AcpEventData<"taskUpdated">, directory };
  }
  if (event.type === "rpc.acp.taskRemoved") {
    return { type: "taskRemoved", data: event.data as AcpEventData<"taskRemoved">, directory };
  }
  if (event.type === "rpc.acp.timelinePatch") {
    return { type: "timelinePatch", data: event.data as AcpEventData<"timelinePatch">, directory };
  }
  return undefined;
}
