import type { Rpc } from "@opencode/plugin/rpc";

import type { AcpRpc } from "../../rpc";

type AcpEvents = (typeof AcpRpc)["events"];
type AcpEventData<K extends keyof AcpEvents> = Rpc.Output<AcpEvents[K]["schema"]>;

export type ParsedAcpEvent =
  | { readonly type: "taskUpdated"; readonly data: AcpEventData<"taskUpdated">; readonly directory?: string }
  | { readonly type: "taskRemoved"; readonly data: AcpEventData<"taskRemoved">; readonly directory?: string }
  | { readonly type: "timelinePatch"; readonly data: AcpEventData<"timelinePatch">; readonly directory?: string };

interface RawServerEventPayload {
  readonly eventLocation?: { readonly directory?: string };
}

/** Narrows an `rpc.acp.*` `ServerEvent` into a strongly-typed discriminated union. */
export function parseAcpEvent(event: ServerEvent): ParsedAcpEvent | undefined {
  if (typeof event.data !== "object" || event.data === null || Array.isArray(event.data)) {
    return undefined;
  }
  const raw = event.data as RawServerEventPayload;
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
