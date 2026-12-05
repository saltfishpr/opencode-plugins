import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { LOG_LEVELS } from "./log.js";

export const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

/** Optimistic-concurrency counter shared by the settings views and mutations. */
const RevisionSchema = z.number().int().min(0);

const MutationResultSchema = z.strictObject({
  status: z.string(),
  field: z.string().optional(),
});
export type MutationResult = z.infer<typeof MutationResultSchema>;

const GetSettingsInputSchema = z.strictObject({});
const AgentFields = {
  id: z.string(),
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
};

const AgentInputSchema = z.strictObject({
  ...AgentFields,
  env: z.record(z.string(), z.string().nullable()),
});
export type AgentInput = z.infer<typeof AgentInputSchema>;

const AgentViewSchema = z.strictObject({
  ...AgentFields,
  envKeys: z.array(z.string()),
  enabled: z.boolean(),
});
export type AgentView = z.infer<typeof AgentViewSchema>;

const SettingsViewSchema = z.strictObject({
  revision: RevisionSchema,
  agents: z.array(AgentViewSchema),
  logLevel: z.enum(LOG_LEVELS),
});
export type SettingsView = z.infer<typeof SettingsViewSchema>;

export const PRESETS = [
  { id: "agy", name: "Antigravity", command: "agy", args: ["acp", "--process-per-session"], env: {} },
] as const satisfies readonly AgentInput[];

export const AcpRpc = Rpc.define({
  id: "acp",
  events: {},
  methods: {
    getSettings: { input: GetSettingsInputSchema, output: SettingsViewSchema },
    saveAgent: {
      input: z.strictObject({ revision: RevisionSchema, create: z.boolean(), agent: AgentInputSchema }),
      output: MutationResultSchema,
    },
    removeAgent: {
      input: z.strictObject({ revision: RevisionSchema, id: z.string() }),
      output: MutationResultSchema,
    },
    setEnabled: {
      input: z.strictObject({ revision: RevisionSchema, id: z.string(), enabled: z.boolean() }),
      output: MutationResultSchema,
    },
    setLogLevel: {
      input: z.strictObject({ revision: RevisionSchema, logLevel: z.enum(LOG_LEVELS) }),
      output: MutationResultSchema,
    },
  },
});
