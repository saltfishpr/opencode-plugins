import { z } from "zod";

/** Optional fields tolerate any stored value; one bad field must not discard the whole binding. */
const optionalText = z
  .unknown()
  .transform((value) => (typeof value === "string" && value.length > 0 ? value : undefined))
  .optional();

const AcpMetadataSchema = z
  .object({
    agent: z.string().min(1),
    /** Session ID in ACP. */
    session: z.string().min(1),
    cwd: optionalText,
    updatedAt: optionalText,
    mode: optionalText,
  })
  .readonly();

const MetadataSchema = z.object({ acp: AcpMetadataSchema.optional() });

export type StoredAcpMetadata = z.infer<typeof AcpMetadataSchema>;

export interface ResolvedAcpSessionMetadata extends StoredAcpMetadata {
  readonly cwd: string;
}

export function readStoredAcpMetadata(metadata: unknown): StoredAcpMetadata | undefined {
  const parsed = MetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data.acp : undefined;
}
