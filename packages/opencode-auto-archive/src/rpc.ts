import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

import { MAX_IDLE_DAYS, MIN_IDLE_DAYS } from "./config.js";

/** Optimistic-concurrency counter shared by every settings view. */
const RevisionSchema = z.int().min(0);
const IdleDaysSchema = z.int().min(MIN_IDLE_DAYS).max(MAX_IDLE_DAYS);

export const RunSummarySchema = z
  .strictObject({
    scanning: z.boolean(),
    lastRunAt: z.number().optional(),
    nextRunAt: z.number().optional(),
    scanned: z.int().min(0).optional(),
    archived: z.int().min(0).optional(),
    failed: z.int().min(0).optional(),
    error: z.enum(["aborted", "failed"]).optional(),
  })
  .readonly();
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const SettingsViewSchema = z
  .strictObject({
    revision: RevisionSchema,
    enabled: z.boolean(),
    idleDays: IdleDaysSchema,
    defaultIdleDays: z.int(),
    presets: z.array(z.int()).readonly(),
    minIdleDays: z.int(),
    maxIdleDays: z.int(),
    status: RunSummarySchema,
  })
  .readonly();
export type SettingsView = z.infer<typeof SettingsViewSchema>;

export const MutationResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ok") }),
  z.strictObject({ status: z.literal("conflict") }),
  z.strictObject({ status: z.literal("saveFailed") }),
]);
export type MutationResult = z.infer<typeof MutationResultSchema>;

export const PreviewSchema = z
  .strictObject({
    count: z.int().min(0),
    /** Oldest last-activity time among the matching sessions, when any match. */
    oldestAt: z.number().optional(),
  })
  .readonly();
export type Preview = z.infer<typeof PreviewSchema>;

export const RunResultSchema = z
  .strictObject({
    archived: z.int().min(0),
    scanned: z.int().min(0),
    failed: z.int().min(0),
  })
  .readonly();
export type RunResult = z.infer<typeof RunResultSchema>;

export const AutoArchiveRpc = Rpc.define({
  id: "opencode-auto-archive",
  events: {},
  methods: {
    getSettings: { input: z.strictObject({}), output: SettingsViewSchema },
    updateSettings: {
      input: z.strictObject({
        revision: RevisionSchema,
        enabled: z.boolean().optional(),
        idleDays: IdleDaysSchema.optional(),
      }),
      output: MutationResultSchema,
    },
    preview: { input: z.strictObject({}), output: PreviewSchema },
    runNow: { input: z.strictObject({}), output: RunResultSchema },
  },
});
