import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

import { AvailableModelSchema, BudgetSchema, PLUGIN_ID, RoleConfigSchema } from "./config.js";

/** Optimistic-concurrency counter shared by every settings view. */
const RevisionSchema = z.int().min(0);

export { AvailableModelSchema, BudgetSchema, RoleConfigSchema };
export type { AvailableModel, Budget, RoleConfig } from "./config.js";

export const SettingsViewSchema = z
  .strictObject({
    revision: RevisionSchema,
    upstreamVersion: z.string(),
    skillCount: z.int().min(0),
    workflowCommandCount: z.int().min(0),
    budget: BudgetSchema,
    roles: RoleConfigSchema,
    defaults: RoleConfigSchema,
    availableModels: z.array(AvailableModelSchema).readonly(),
    unavailableModels: z.array(z.string()).readonly(),
  })
  .readonly();

export type SettingsView = z.infer<typeof SettingsViewSchema>;

export const MutationResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ok") }),
  z.strictObject({ status: z.literal("conflict") }),
  z.strictObject({ status: z.literal("invalid"), message: z.string() }),
  z.strictObject({ status: z.literal("saveFailed") }),
]);

export type MutationResult = z.infer<typeof MutationResultSchema>;

export const PstackRpc = Rpc.define({
  id: PLUGIN_ID,
  events: {},
  methods: {
    getSettings: { input: z.strictObject({}), output: SettingsViewSchema },
    updateSettings: {
      input: z.strictObject({
        revision: RevisionSchema,
        budget: BudgetSchema,
        roles: RoleConfigSchema,
      }),
      output: MutationResultSchema,
    },
    applyBudget: {
      input: z.strictObject({
        revision: RevisionSchema,
        budget: BudgetSchema,
      }),
      output: MutationResultSchema,
    },
    resetSettings: {
      input: z.strictObject({
        revision: RevisionSchema,
      }),
      output: MutationResultSchema,
    },
  },
});
