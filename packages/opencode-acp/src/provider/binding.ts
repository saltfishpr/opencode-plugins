import { isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { AGENT_ID } from "../rpc.js";

export const ACP_PROVIDER_PREFIX = "acp-";
export const HEADER_SESSION_ID = "x-acp-session-id";
export const HEADER_REQUEST_KIND = "x-acp-request-kind";
export const HEADER_VARIANT = "x-acp-variant";
export const METADATA_KEY = "acpProvider";

export interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface SessionBinding {
  readonly kind: "acp" | "native";
  readonly ownerSessionID: string;
  readonly providerID?: string;
  readonly agentID?: string;
  readonly acpSessionID?: string;
  readonly directory?: string;
  readonly lastModel?: ModelRef;
  readonly invalidatedReason?: "reverted";
}

const ModelRefSchema = z.object({
  providerID: z.string().min(1),
  id: z.string().min(1),
  variant: z.string().optional(),
});

const SessionBindingSchema = z
  .object({
    kind: z.enum(["acp", "native"]),
    ownerSessionID: z.string().min(1),
    providerID: z.string().min(1).optional(),
    agentID: z.string().min(1).optional(),
    acpSessionID: z.string().min(1).optional(),
    directory: z.string().min(1).optional(),
    lastModel: ModelRefSchema.optional(),
    invalidatedReason: z.literal("reverted").optional(),
  })
  .refine((binding) => {
    if (binding.kind === "native") return true;
    return (
      binding.agentID !== undefined &&
      AGENT_ID.test(binding.agentID) &&
      binding.providerID === providerIDFor(binding.agentID) &&
      (binding.acpSessionID === undefined
        ? binding.directory === undefined
        : binding.directory !== undefined && isAbsolute(binding.directory))
    );
  });

const LegacyAcpSchema = z.object({
  agent: z.string().regex(AGENT_ID),
  session: z.string().min(1),
  cwd: z.string().refine(isAbsolute),
});

export type BindingSession = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

export type BindingRead =
  | { readonly status: "unbound" }
  | { readonly status: "bound"; readonly source: "current" | "legacy"; readonly binding: SessionBinding }
  | {
      readonly status: "invalid";
      readonly reason: "invalid-metadata" | "incomplete-legacy-acp" | "conflicting-legacy-binding";
    };

const bindingQueues = new Map<string, Promise<void>>();

export function providerIDFor(agentID: string): string {
  return `${ACP_PROVIDER_PREFIX}${agentID}`;
}

export function isAcpProviderID(providerID: string): boolean {
  return providerID.startsWith(ACP_PROVIDER_PREFIX) && providerID.length > ACP_PROVIDER_PREFIX.length;
}

export function agentIDFromProvider(providerID: string): string | undefined {
  if (!isAcpProviderID(providerID)) return undefined;
  const agentID = providerID.slice(ACP_PROVIDER_PREFIX.length);
  return AGENT_ID.test(agentID) ? agentID : undefined;
}

export function readBinding(metadata: Record<string, unknown> | undefined, ownerSessionID: string): BindingRead {
  const raw = metadata?.[METADATA_KEY];
  const legacy = metadata?.["acp"];
  if (raw != null && typeof raw !== "string") {
    const parsed = SessionBindingSchema.safeParse(raw);
    return parsed.success
      ? { status: "bound", source: "current", binding: parsed.data }
      : { status: "invalid", reason: "invalid-metadata" };
  }
  if (raw === "native") {
    return legacy == null
      ? { status: "bound", source: "legacy", binding: { kind: "native", ownerSessionID } }
      : { status: "invalid", reason: "conflicting-legacy-binding" };
  }
  if (raw != null && !AGENT_ID.test(raw)) return { status: "invalid", reason: "invalid-metadata" };
  if (raw == null && legacy == null) return { status: "unbound" };

  const parsed = LegacyAcpSchema.safeParse(legacy);
  if (!parsed.success) return { status: "invalid", reason: "incomplete-legacy-acp" };
  const { agent, session, cwd } = parsed.data;
  if (raw != null && raw !== agent) return { status: "invalid", reason: "conflicting-legacy-binding" };
  return {
    status: "bound",
    source: "legacy",
    binding: {
      kind: "acp",
      ownerSessionID,
      providerID: providerIDFor(agent),
      agentID: agent,
      acpSessionID: session,
      directory: cwd,
    },
  };
}

export function bindingForRequest(current: BindingRead): SessionBinding | undefined {
  if (current.status === "invalid") {
    throw new Error(`This session has an invalid ACP binding (${current.reason}). Please start a new session.`);
  }
  return current.status === "bound" ? current.binding : undefined;
}

export function ownsAcpBinding(session: BindingSession, binding: SessionBinding): boolean {
  return session.fork === undefined && binding.ownerSessionID === session.id;
}

export function assertAcpSession(
  session: BindingSession,
  binding: SessionBinding | undefined,
  providerID: string,
): void {
  if (binding?.kind === "native") {
    throw new Error("Native sessions cannot switch to an ACP provider. Please start a new session.");
  }
  if (session.fork !== undefined || (binding !== undefined && !ownsAcpBinding(session, binding))) {
    throw new Error("Forked ACP sessions are not supported yet. Please start a new session.");
  }
  if (session.revert !== undefined || binding?.invalidatedReason === "reverted") {
    throw new Error("ACP sessions do not support reverting history. Please start a new session.");
  }
  if (binding !== undefined && binding.providerID !== providerID) {
    throw new Error("This session is bound to an ACP provider and cannot switch to another provider.");
  }
}

type SessionMetadata = NonNullable<Parameters<Plugin.Context["session"]["update"]>[0]["metadata"]>;
type SessionMetadataValue = SessionMetadata[string];

function serializeModelRef(ref: ModelRef): Record<string, SessionMetadataValue> {
  const out: Record<string, SessionMetadataValue> = {
    providerID: ref.providerID,
    id: ref.id,
  };
  if (ref.variant !== undefined) out["variant"] = ref.variant;
  return out;
}

function serializeBinding(binding: SessionBinding): Record<string, SessionMetadataValue> {
  const out: Record<string, SessionMetadataValue> = {
    kind: binding.kind,
    ownerSessionID: binding.ownerSessionID,
  };
  if (binding.providerID !== undefined) out["providerID"] = binding.providerID;
  if (binding.agentID !== undefined) out["agentID"] = binding.agentID;
  if (binding.acpSessionID !== undefined) out["acpSessionID"] = binding.acpSessionID;
  if (binding.directory !== undefined) out["directory"] = binding.directory;
  if (binding.lastModel !== undefined) out["lastModel"] = serializeModelRef(binding.lastModel);
  if (binding.invalidatedReason !== undefined) out["invalidatedReason"] = binding.invalidatedReason;
  return out;
}

/**
 * Serializes read-modify-write updates to a session's ACP binding metadata.
 * Concurrent callers for the same sessionID execute in FIFO order.
 */
export function updateBinding(
  ctx: Plugin.Context,
  sessionID: string,
  updater: (current: BindingRead, session: BindingSession) => SessionBinding | undefined,
): Promise<BindingRead> {
  const previous = bindingQueues.get(sessionID) ?? Promise.resolve();

  const run = async (): Promise<BindingRead> => {
    const session = await ctx.session.get({ sessionID });
    const current = readBinding(session.metadata, session.id);
    const next = updater(current, session);
    if (next === undefined || current.status === "invalid") return current;

    const serialized = serializeBinding(next);
    if (
      current.status === "bound" &&
      current.source === "current" &&
      JSON.stringify(serializeBinding(current.binding)) === JSON.stringify(serialized)
    ) {
      return current;
    }

    const nextMetadata: Record<string, SessionMetadataValue> = { ...session.metadata, [METADATA_KEY]: serialized };
    if (current.status === "bound" && current.source === "legacy") delete nextMetadata["acp"];

    await ctx.session.update({
      sessionID,
      metadata: nextMetadata,
    });
    return { status: "bound", source: "current", binding: next };
  };

  const result = previous.then(run, run);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  bindingQueues.set(sessionID, tail);

  void tail.finally(() => {
    if (bindingQueues.get(sessionID) === tail) {
      bindingQueues.delete(sessionID);
    }
  });

  return result;
}

export function readHeader(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (headers === undefined) return undefined;
  if (headers[name] !== undefined) return headers[name];

  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}
