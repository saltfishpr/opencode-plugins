import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const PLUGIN_ID = "opencode-predict";
export const MAX_SUGGESTION_CHARS = 80;

export const SuggestNextInputSchema = z.strictObject({
  sessionID: z.string().min(1),
});

export const SuggestNextOutputSchema = z.strictObject({
  suggestion: z.string().nullable(),
});

export type SuggestNextInput = z.infer<typeof SuggestNextInputSchema>;
export type SuggestNextOutput = z.infer<typeof SuggestNextOutputSchema>;

export const PredictRpc = Rpc.define({
  id: PLUGIN_ID,
  events: {},
  methods: {
    suggestNext: {
      input: SuggestNextInputSchema,
      output: SuggestNextOutputSchema,
    },
  },
});
