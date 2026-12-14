import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const CACHE_TTL_MS = 60_000;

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
  windows: z.array(QuotaWindowSchema),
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

export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;
export type Balance = z.infer<typeof BalanceSchema>;
export type QuotaData = z.infer<typeof SubscriptionQuotaSchema> | z.infer<typeof BalanceQuotaSchema>;
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;

export const Quota = Rpc.define({
  id: "opencode-quota-monitor",
  events: {},
  methods: {
    read: {
      input: z.strictObject({
        providerID: z.string(),
      }),
      output: QuotaSnapshotSchema.nullable(),
      errors: {
        unavailable: z.strictObject({
          reason: z.string(),
        }),
      },
    },
  },
});
