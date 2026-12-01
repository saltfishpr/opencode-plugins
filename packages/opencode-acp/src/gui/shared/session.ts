import type { MountedSession } from "@opencode/plugin/gui";
import { readStoredAcpMetadata, type StoredAcpMetadata } from "../../session-metadata.js";

/** The package a provider uses when it is backed by this plugin. */
export const ACP_PACKAGE = "aisdk:acp";

/** Reads `metadata.acp` from the loaded session, if the server bound it to an ACP session. */
export function acpMetadataOf(session: MountedSession): StoredAcpMetadata | undefined {
  let metadata: unknown;
  try {
    metadata = session.server.data.session.get(session.id)?.metadata;
  } catch {
    return undefined;
  }

  return readStoredAcpMetadata(metadata);
}

/**
 * The ACP provider a session uses. A bound session answers from `metadata.acp`;
 * an unbound one answers from its committed model when the provider's package
 * is this plugin. The composer's unsent model selection is not considered.
 */
export function acpProviderID(session: MountedSession): string | undefined {
  let providerID: string | undefined;
  try {
    providerID = session.server.data.session.get(session.id)?.model?.providerID;
  } catch {
    return undefined;
  }

  const metadata = acpMetadataOf(session);
  if (metadata !== undefined) return metadata.agent;
  if (providerID === undefined) return undefined;

  const provider = session.server.data.location.provider
    .list({ directory: session.directory })
    ?.find((item) => item.id === providerID && item.package === ACP_PACKAGE);
  return provider === undefined ? undefined : providerID;
}

export function isAcpSession(session: MountedSession): boolean {
  return acpProviderID(session) !== undefined;
}
