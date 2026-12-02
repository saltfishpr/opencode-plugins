import { z } from "zod";

/** `updatedAt` and `mode` are optional; a stored value of another type reads as absent. */
const optionalText = z
  .unknown()
  .transform((value) => (typeof value === "string" && value.length > 0 ? value : undefined))
  .optional();

const AcpMetadataSchema = z
  .object({
    agent: z.string().min(1),
    /** Session ID in ACP. */
    session: z.string().min(1),
    cwd: z.string().min(1),
    updatedAt: optionalText,
    mode: optionalText,
  })
  .readonly();

/**
 * The provider a conversation belongs to: `"native"`, or the provider ID of the
 * ACP provider it started with. It is a plain string so any stored value of
 * another type reads as absent.
 */
const acpProvider = z
  .unknown()
  .transform((value) => (typeof value === "string" && value.length > 0 ? value : undefined))
  .optional();

const MetadataSchema = z.object({ acp: AcpMetadataSchema.optional(), acpProvider });

export type AcpSessionMetadata = z.infer<typeof AcpMetadataSchema>;

export function readAcpMetadata(metadata: unknown): AcpSessionMetadata | undefined {
  const parsed = MetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data.acp : undefined;
}

/** The provider recorded for a conversation; absent on sessions created before this field. */
export function readAcpProvider(metadata: unknown): string | undefined {
  const parsed = MetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data.acpProvider : undefined;
}

/**
 * The provider a conversation belongs to. Sessions created before
 * `acpProvider` existed fall back to the ACP agent they were bound to.
 */
export function readRecordedProvider(metadata: unknown): string | undefined {
  return readAcpProvider(metadata) ?? readAcpMetadata(metadata)?.agent;
}
