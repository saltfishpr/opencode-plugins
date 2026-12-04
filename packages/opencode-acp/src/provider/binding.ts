import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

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

const SessionBindingSchema = z.object({
  kind: z.enum(["acp", "native"]),
  ownerSessionID: z.string().min(1),
  providerID: z.string().min(1).optional(),
  agentID: z.string().min(1).optional(),
  acpSessionID: z.string().min(1).optional(),
  directory: z.string().min(1).optional(),
  lastModel: ModelRefSchema.optional(),
  invalidatedReason: z.literal("reverted").optional(),
});

const bindingQueues = new Map<string, Promise<void>>();

export function providerIDFor(agentID: string): string {
  return `${ACP_PROVIDER_PREFIX}${agentID}`;
}

export function isAcpProviderID(providerID: string): boolean {
  return providerID.startsWith(ACP_PROVIDER_PREFIX) && providerID.length > ACP_PROVIDER_PREFIX.length;
}

export function agentIDFromProvider(providerID: string): string | undefined {
  if (!isAcpProviderID(providerID)) return undefined;
  return providerID.slice(ACP_PROVIDER_PREFIX.length);
}

export function readBinding(metadata: Record<string, unknown> | undefined): SessionBinding | undefined {
  if (metadata === undefined) return undefined;
  const raw = metadata[METADATA_KEY];
  if (raw === undefined || raw === null) return undefined;
  const parsed = SessionBindingSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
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
  updater: (current: SessionBinding | undefined) => SessionBinding | undefined,
): Promise<SessionBinding | undefined> {
  const previous = bindingQueues.get(sessionID) ?? Promise.resolve();

  const run = async (): Promise<SessionBinding | undefined> => {
    const session = await ctx.session.get({ sessionID });
    const current = readBinding(session.metadata);
    const next = updater(current);

    if (
      next === undefined &&
      current === undefined &&
      (session.metadata === undefined || !(METADATA_KEY in session.metadata))
    ) {
      return undefined;
    }

    const nextMetadata: Record<string, SessionMetadataValue> = { ...(session.metadata ?? {}) };
    if (next === undefined) {
      delete nextMetadata[METADATA_KEY];
    } else {
      nextMetadata[METADATA_KEY] = serializeBinding(next);
    }

    await ctx.session.update({
      sessionID,
      metadata: nextMetadata,
    });
    return next;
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
