import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const FETCH_ERROR_REASONS = ["http", "timeout", "network"] as const;
export type FetchErrorReason = (typeof FETCH_ERROR_REASONS)[number];
export const UNAVAILABLE_REASONS = [...FETCH_ERROR_REASONS, "credential"] as const;
export const QuotaUnavailableReasonSchema = z.enum(UNAVAILABLE_REASONS);
export type QuotaUnavailableReason = z.infer<typeof QuotaUnavailableReasonSchema>;

const QuotaWindowSchema = z.strictObject({
  label: z.string(),
  /** Remaining percentage in the range 0–100. */
  remaining: z.number().min(0).max(100),
  /** Unix timestamp in milliseconds. */
  resetsAt: z.number().optional(),
});

const BalanceSchema = z.strictObject({
  /** Monetary amount; zero and negative balances are valid. */
  remaining: z.number(),
  /** Uppercase ISO 4217 currency code, such as USD or CNY. */
  currency: z.string(),
});

const SubscriptionQuotaSchema = z.strictObject({
  mode: z.literal("subscription"),
  windows: z.array(QuotaWindowSchema).min(1),
});

const BalanceQuotaSchema = z.strictObject({
  mode: z.literal("balance"),
  balances: z.array(BalanceSchema).min(1),
});

/** `updatedAt` is a Unix timestamp in milliseconds. */
export const QuotaSnapshotSchema = z.discriminatedUnion("mode", [
  SubscriptionQuotaSchema.extend({ updatedAt: z.number() }),
  BalanceQuotaSchema.extend({ updatedAt: z.number() }),
]);

export const QuotaReadOutputSchema = z.strictObject({
  quota: QuotaSnapshotSchema.nullable(),
  refreshAfterMs: z.number().int().min(1000).nullable(),
});

export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;
export type Balance = z.infer<typeof BalanceSchema>;
export type SubscriptionQuota = z.infer<typeof SubscriptionQuotaSchema>;
export type BalanceQuota = z.infer<typeof BalanceQuotaSchema>;
export type QuotaData = SubscriptionQuota | BalanceQuota;
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;
export type QuotaReadOutput = z.infer<typeof QuotaReadOutputSchema>;

export const Quota = Rpc.define({
  id: "opencode-quota-monitor",
  events: {},
  methods: {
    read: {
      input: z.strictObject({
        providerID: z.string(),
      }),
      output: QuotaReadOutputSchema,
      errors: {
        unavailable: z.strictObject({
          reason: QuotaUnavailableReasonSchema,
        }),
      },
    },
  },
});
