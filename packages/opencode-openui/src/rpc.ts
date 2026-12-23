import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

import { OPENUI_PLUGIN_ID, OPENUI_PROFILE, OPENUI_PROTOCOL_VERSION } from "../shared/display";
import { isEvaluateResponse } from "../shared/display-guard";
import { isValidInputs, type OpenUIInputs } from "../shared/inputs";
import { PROTOCOL_LIMITS } from "../shared/limits";

const version = { v: z.literal(OPENUI_PROTOCOL_VERSION), profile: z.literal(OPENUI_PROFILE) };

export const OpenUI = Rpc.define({
  id: OPENUI_PLUGIN_ID,
  events: {},
  methods: {
    evaluate: {
      input: z.strictObject({
        ...version,
        source: z
          .string()
          .max(PROTOCOL_LIMITS.sourceChars)
          .refine((value) => value.trim().length > 0),
        inputs: z.custom<OpenUIInputs>(isValidInputs, "Invalid or oversized card inputs"),
      }),
      output: z.unknown().refine(isEvaluateResponse, "Invalid OpenUI response"),
      errors: {},
    },
  },
});
