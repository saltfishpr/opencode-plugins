import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const BrowserMcpHeaderSchema = z
  .strictObject({
    name: z.string(),
    value: z.string(),
  })
  .readonly();

export const BrowserHttpMcpConfigSchema = z
  .strictObject({
    type: z.literal("http"),
    name: z.string(),
    url: z.string(),
    headers: z.array(BrowserMcpHeaderSchema).readonly(),
  })
  .readonly();

export const BrowserReserveOutputSchema = z.discriminatedUnion("available", [
  z
    .strictObject({
      available: z.literal(false),
    })
    .readonly(),
  z
    .strictObject({
      available: z.literal(true),
      reservationId: z.string(),
      mcp: BrowserHttpMcpConfigSchema,
    })
    .readonly(),
]);

export const BrowserErrorSchema = z.strictObject({ code: z.string() });

export type BrowserMcpHeader = z.infer<typeof BrowserMcpHeaderSchema>;
export type BrowserHttpMcpConfig = z.infer<typeof BrowserHttpMcpConfigSchema>;
export type BrowserReserveOutput = z.infer<typeof BrowserReserveOutputSchema>;

export const BrowserRpc = Rpc.define({
  id: "opencode-browser",
  events: {},
  methods: {
    reserveDelegation: {
      input: z.strictObject({
        parentSessionID: z.string(),
        taskId: z.string(),
        agent: z.string().optional(),
        title: z.string().optional(),
      }),
      output: BrowserReserveOutputSchema,
      errors: { browser: BrowserErrorSchema },
    },
    activateDelegation: {
      input: z.strictObject({
        reservationId: z.string(),
        acpSessionID: z.string().optional(),
        agent: z.string().optional(),
        title: z.string().optional(),
      }),
      output: z.strictObject({ active: z.boolean() }),
      errors: { browser: BrowserErrorSchema },
    },
    releaseDelegation: {
      input: z.strictObject({ reservationId: z.string() }),
      output: z.strictObject({ released: z.boolean() }),
      errors: { browser: BrowserErrorSchema },
    },
  },
});
