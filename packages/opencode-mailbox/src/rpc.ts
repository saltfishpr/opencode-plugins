import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const MAX_GROUP_NAME_LENGTH = 32;

/**
 * Normalizes a communication group name to lowercase ASCII letters, digits, and hyphens.
 * Returns `undefined` when the normalized name is empty or exceeds `MAX_GROUP_NAME_LENGTH`.
 */
export function normalizeGroupName(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0 || cleaned.length > MAX_GROUP_NAME_LENGTH) return undefined;
  return cleaned;
}

const NonEmptyString = z.string().trim().min(1);

export const MailboxErrorCodeSchema = z.enum([
  "team_limit",
  "depth_limit",
  "reservation_not_found",
  "reservation_expired",
  "reservation_closed",
  "auth_mode_mismatch",
  "binding_conflict",
  "parent_unavailable",
  "mcp_endpoint_unavailable",
  "invalid_external_ref",
  "invalid_group",
  "group_forbidden",
  "group_mismatch",
  "group_limit",
  "group_unavailable",
  "internal_error",
]);

export const MailboxErrorSchema = z
  .strictObject({
    code: MailboxErrorCodeSchema,
  })
  .readonly();

/**
 * Optional non-authenticating reference attached by external callers (for example `acp.task` / `acp.session`).
 * The reserved prefix `opencode.` is rejected to keep host authentication namespaces isolated.
 */
export const MailboxExternalRefSchema = z
  .strictObject({
    namespace: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9._:-]*$/)
      .refine((ns) => !ns.startsWith("opencode."), {
        message: "External reference namespace must not use reserved prefix 'opencode.'.",
      }),
    id: z.string().min(1).max(256),
  })
  .readonly();

export const MailboxMcpHeaderSchema = z
  .strictObject({
    name: z.string(),
    value: z.string(),
  })
  .readonly();

export const MailboxHttpMcpConfigSchema = z
  .strictObject({
    type: z.literal("http"),
    name: z.literal("opencode-mailbox"),
    url: z.string(),
    headers: z.array(MailboxMcpHeaderSchema).readonly(),
  })
  .readonly();

export const MailboxSessionReservationSchema = z
  .strictObject({
    mailboxId: z.string(),
    state: z.enum(["pending", "active"]),
    address: z.string(),
    parentAddress: z.string(),
    group: z.string().nullable(),
    constantBlock: z.string(),
    reused: z.boolean(),
  })
  .readonly();

export const MailboxMcpReservationSchema = z
  .strictObject({
    mailboxId: z.string(),
    state: z.literal("pending"),
    address: z.string(),
    parentAddress: z.string(),
    group: z.string().nullable(),
    constantBlock: z.string(),
    mcp: MailboxHttpMcpConfigSchema,
  })
  .readonly();

export const MailboxActivationOutputSchema = z
  .strictObject({
    mailboxId: z.string(),
    address: z.string(),
    generation: z.number().int().nonnegative(),
  })
  .readonly();

export const ReserveSessionInputSchema = z.strictObject({
  parentSessionID: NonEmptyString,
  parentAgent: NonEmptyString.optional(),
  resumeSessionID: NonEmptyString.optional(),
  alias: NonEmptyString.optional(),
  title: NonEmptyString.optional(),
  group: z.string().optional(),
});

export const ActivateSessionInputSchema = z.strictObject({
  mailboxId: NonEmptyString,
  sessionID: NonEmptyString,
  agent: NonEmptyString.optional(),
  title: NonEmptyString.optional(),
});

export const ReserveMcpInputSchema = z.strictObject({
  parentSessionID: NonEmptyString,
  parentAgent: NonEmptyString.optional(),
  alias: NonEmptyString.optional(),
  title: NonEmptyString.optional(),
  group: z.string().optional(),
  externalRefs: z.array(MailboxExternalRefSchema).max(8).optional(),
});

export const ActivateMcpInputSchema = z.strictObject({
  mailboxId: NonEmptyString,
  agent: NonEmptyString.optional(),
  title: NonEmptyString.optional(),
  externalRefs: z.array(MailboxExternalRefSchema).max(8).optional(),
});

export const ReleaseMailboxInputSchema = z.strictObject({
  mailboxId: NonEmptyString,
});

export type MailboxErrorCode = z.infer<typeof MailboxErrorCodeSchema>;
export type MailboxExternalRef = z.infer<typeof MailboxExternalRefSchema>;
export type MailboxHttpMcpConfig = z.infer<typeof MailboxHttpMcpConfigSchema>;
export type MailboxSessionReservation = z.infer<typeof MailboxSessionReservationSchema>;
export type MailboxMcpReservation = z.infer<typeof MailboxMcpReservationSchema>;
export type MailboxActivationOutput = z.infer<typeof MailboxActivationOutputSchema>;
export type ReserveSessionInput = z.infer<typeof ReserveSessionInputSchema>;
export type ActivateSessionInput = z.infer<typeof ActivateSessionInputSchema>;
export type ReserveMcpInput = z.infer<typeof ReserveMcpInputSchema>;
export type ActivateMcpInput = z.infer<typeof ActivateMcpInputSchema>;
export type ReleaseMailboxInput = z.infer<typeof ReleaseMailboxInputSchema>;

export const MailboxRpc = Rpc.define({
  id: "opencode-mailbox",
  events: {},
  methods: {
    reserveSession: {
      input: ReserveSessionInputSchema,
      output: MailboxSessionReservationSchema,
      errors: { mailbox: MailboxErrorSchema },
    },
    activateSession: {
      input: ActivateSessionInputSchema,
      output: MailboxActivationOutputSchema,
      errors: { mailbox: MailboxErrorSchema },
    },
    reserveMcp: {
      input: ReserveMcpInputSchema,
      output: MailboxMcpReservationSchema,
      errors: { mailbox: MailboxErrorSchema },
    },
    activateMcp: {
      input: ActivateMcpInputSchema,
      output: MailboxActivationOutputSchema,
      errors: { mailbox: MailboxErrorSchema },
    },
    releaseMailbox: {
      input: ReleaseMailboxInputSchema,
      output: z.strictObject({ released: z.boolean() }).readonly(),
      errors: { mailbox: MailboxErrorSchema },
    },
  },
});
