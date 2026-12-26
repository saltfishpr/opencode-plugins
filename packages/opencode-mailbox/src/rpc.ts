import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const MailboxAcpAccessSchema = z
  .strictObject({
    url: z.string(),
    token: z.string(),
    headers: z.array(z.strictObject({ name: z.string(), value: z.string() })).readonly(),
  })
  .readonly();

export const MailboxReservationSchema = z
  .strictObject({
    reservationId: z.string(),
    address: z.string(),
    parentAddress: z.string(),
    constantBlock: z.string(),
    acp: MailboxAcpAccessSchema.optional(),
  })
  .readonly();

export const MailboxActivateInputSchema = z.strictObject({
  reservationId: z.string(),
  nativeSessionID: z.string().optional(),
  acpTaskID: z.string().optional(),
  acpSessionID: z.string().optional(),
  agent: z.string().optional(),
  title: z.string().optional(),
});

export const MailboxErrorSchema = z.strictObject({ code: z.string() });

export type MailboxAcpAccess = z.infer<typeof MailboxAcpAccessSchema>;
export type MailboxReservation = z.infer<typeof MailboxReservationSchema>;
export type MailboxActivateInput = z.infer<typeof MailboxActivateInputSchema>;

export const MailboxRpc = Rpc.define({
  id: "opencode-mailbox",
  events: {},
  methods: {
    reserveDelegation: {
      input: z.strictObject({
        parentSessionID: z.string(),
        parentAgent: z.string().optional(),
        kind: z.enum(["native", "acp"]),
        sessionID: z.string().optional(),
        alias: z.string().optional(),
        title: z.string().optional(),
      }),
      output: MailboxReservationSchema,
      errors: { mailbox: MailboxErrorSchema },
    },
    activateDelegation: {
      input: MailboxActivateInputSchema,
      output: z.strictObject({ address: z.string() }),
      errors: { mailbox: MailboxErrorSchema },
    },
    releaseDelegation: {
      input: z.strictObject({ reservationId: z.string() }),
      output: z.strictObject({ released: z.boolean() }),
      errors: { mailbox: MailboxErrorSchema },
    },
  },
});
