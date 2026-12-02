import { readRecordedProvider } from "./session-metadata.js";

/** Recorded for every provider that is not backed by an ACP provider. */
export const NATIVE_PROVIDER = "native";

/** The provider a model belongs to: `"native"` or the ACP provider ID. */
export function providerOf(providerID: string, isAcpProvider: (providerID: string) => boolean): string {
  return isAcpProvider(providerID) ? providerID : NATIVE_PROVIDER;
}

/**
 * The provider recorded for a conversation, falling back to the model the
 * caller considers the last used one when the metadata predates the field.
 */
export function recordedProvider(
  metadata: unknown,
  fallback: { providerID: string } | undefined,
  isAcpProvider: (providerID: string) => boolean,
): string | undefined {
  const recorded = readRecordedProvider(metadata);
  if (recorded !== undefined) return recorded;
  return fallback === undefined ? undefined : providerOf(fallback.providerID, isAcpProvider);
}

/** A recorded ACP provider that no longer exists is a read-only conversation. */
export function isReadOnlyProvider(
  recorded: string | undefined,
  isAcpProvider: (providerID: string) => boolean,
): boolean {
  return recorded !== undefined && recorded !== NATIVE_PROVIDER && !isAcpProvider(recorded);
}
