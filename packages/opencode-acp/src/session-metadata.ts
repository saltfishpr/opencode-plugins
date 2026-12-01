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

const MetadataSchema = z.object({ acp: AcpMetadataSchema.optional() });

export type AcpSessionMetadata = z.infer<typeof AcpMetadataSchema>;

export function readAcpMetadata(metadata: unknown): AcpSessionMetadata | undefined {
  const parsed = MetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data.acp : undefined;
}
