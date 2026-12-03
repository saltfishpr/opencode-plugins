import type { SessionGetOutput } from "@opencode/client/promise";
import type { MountedSession } from "@opencode/plugin/gui";
import { NATIVE_PROVIDER, recordedProvider as recordedProviderFor } from "../../provider-policy.js";
import { readAcpMetadata, readAcpProvider, type AcpSessionMetadata } from "../../session-metadata.js";

/** The package a provider uses when it is backed by this plugin. */
export const ACP_PACKAGE = "aisdk:acp";

function loaded(session: MountedSession): SessionGetOutput | undefined {
  try {
    return session.server.data.session.get(session.id);
  } catch {
    return undefined;
  }
}

/** Only top-level sessions not pinned to native can be whole-session ACP projections. */
function isDelegatedRoot(info: SessionGetOutput): boolean {
  return info.parentID === undefined && readAcpProvider(info.metadata) !== NATIVE_PROVIDER;
}

/** Reads `metadata.acp` from the loaded session, if the server bound it to an ACP session. */
export function acpMetadataOf(session: MountedSession): AcpSessionMetadata | undefined {
  const info = loaded(session);
  if (info === undefined || !isDelegatedRoot(info)) return undefined;
  return readAcpMetadata(info.metadata);
}

/**
 * The ACP provider a session uses. A bound session answers from `metadata.acp`;
 * an unbound one answers from its committed model when the provider's package
 * is this plugin. The composer's unsent model selection is not considered.
 */
export function acpProviderID(session: MountedSession): string | undefined {
  const info = loaded(session);
  if (info === undefined || !isDelegatedRoot(info)) return undefined;

  const metadata = readAcpMetadata(info.metadata);
  if (metadata !== undefined) return metadata.agent;

  const providerID = info.model?.providerID;
  if (providerID === undefined || !isAcpProviderID(session, providerID)) return undefined;
  return providerID;
}

/** Whether this provider ID is an ACP provider registered by this plugin. */
export function isAcpProviderID(session: MountedSession, providerID: string): boolean {
  return (
    session.server.data.location.provider
      .list({ directory: session.directory })
      ?.some((item) => item.id === providerID && item.package === ACP_PACKAGE) ?? false
  );
}

/**
 * The provider recorded for a conversation. Sessions created before the field
 * existed fall back to their ACP binding or committed model.
 */
export function recordedProvider(session: MountedSession): string | undefined {
  const info = loaded(session);
  if (info === undefined) return undefined;
  return recordedProviderFor(info.metadata, info.model, (id) => isAcpProviderID(session, id));
}

/** Whether the conversation has started; a bound ACP session has already sent its first prompt. */
export function hasConversation(session: MountedSession): boolean {
  if (acpMetadataOf(session) !== undefined) return true;

  try {
    return session.server.data.session.message
      .list(session.id)
      .some((message) => message.type === "user" || message.type === "assistant");
  } catch {
    return false;
  }
}

export function isAcpSession(session: MountedSession): boolean {
  return acpProviderID(session) !== undefined;
}
