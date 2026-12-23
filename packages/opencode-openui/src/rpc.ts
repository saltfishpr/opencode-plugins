import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

import { DISPLAY_LIMITS, OPENUI_PLUGIN_ID, OPENUI_PROFILE } from "../shared/display";
import { BINDING_NAME_PATTERN, isEvaluateResponse } from "../shared/display-guard";

const version = { v: z.literal(1), profile: z.literal(OPENUI_PROFILE) };

export const OpenUI = Rpc.define({
  id: OPENUI_PLUGIN_ID,
  events: {},
  methods: {
    evaluate: {
      input: z.strictObject({
        ...version,
        source: z
          .string()
          .max(DISPLAY_LIMITS.sourceChars)
          .refine((value) => value.trim().length > 0),
        inputs: z
          .record(
            z.string().regex(BINDING_NAME_PATTERN),
            z.union([z.string().max(DISPLAY_LIMITS.sourceChars), z.tuple([z.number().finite()])]),
          )
          .refine((value) => Object.keys(value).length <= DISPLAY_LIMITS.bindings),
      }),
      output: z.unknown().refine(isEvaluateResponse, "Invalid OpenUI response"),
      errors: {},
    },
  },
});
