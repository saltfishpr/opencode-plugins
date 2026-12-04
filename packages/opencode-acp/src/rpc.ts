import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { LOG_LEVELS } from "./log.js";
import { TaskChangedSchema, TaskSummarySchema } from "./task/schema.js";

export const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

/** Optimistic-concurrency counter shared by the settings views and mutations. */
const RevisionSchema = z.number().int().min(0);

const MutationResultSchema = z.strictObject({
  status: z.string(),
  field: z.string().optional(),
});
export type MutationResult = z.infer<typeof MutationResultSchema>;
export type { TaskSummary } from "./task/schema.js";

const GetSettingsInputSchema = z.strictObject({ refresh: z.boolean().optional() });
const AgentFields = {
  id: z.string(),
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
};

const AgentStatusSchema = z.enum(["disabled", "missing", "discovering", "ready", "failed"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

const AgentModeViewSchema = z.strictObject({
  value: z.string(),
  name: z.string(),
});
export type AgentModeView = z.infer<typeof AgentModeViewSchema>;

const AgentInputSchema = z.strictObject({
  ...AgentFields,
  env: z.record(z.string(), z.string().nullable()),
  /** Omitted keeps the value already stored on the server. */
  defaultMode: z.string().optional(),
});
export type AgentInput = z.infer<typeof AgentInputSchema>;

const AgentViewSchema = z.strictObject({
  ...AgentFields,
  envKeys: z.array(z.string()),
  enabled: z.boolean(),
  status: AgentStatusSchema,
  failure: z.string(),
  modes: z.array(AgentModeViewSchema),
  defaultMode: z.string(),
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

const ElicitationFieldOptionSchema = z.strictObject({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

const ElicitationFieldSchema = z.strictObject({
  key: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  type: z.enum(["string", "number", "integer", "boolean", "multiselect"]),
  format: z.enum(["email", "uri", "date", "date-time"]).optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  pattern: z.string().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minItems: z.number().optional(),
  maxItems: z.number().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
  options: z.array(ElicitationFieldOptionSchema).optional(),
});
export type ElicitationField = z.infer<typeof ElicitationFieldSchema>;

const ElicitationRequestViewSchema = z.strictObject({
  requestID: z.string(),
  formID: z.string(),
  sessionID: z.string(),
  directory: z.string(),
  agentID: z.string(),
  agentName: z.string(),
  taskID: z.string().optional(),
  taskName: z.string().optional(),
  message: z.string().optional(),
  fields: z.array(ElicitationFieldSchema),
  toolCallID: z.string().optional(),
});
export type ElicitationRequestView = z.infer<typeof ElicitationRequestViewSchema>;

const ElicitationCancelledSchema = z.strictObject({
  requestID: z.string(),
  sessionID: z.string(),
  formID: z.string(),
});

export const AcpRpc = Rpc.define({
  id: "acp",
  events: {
    taskChanged: { schema: TaskChangedSchema },
    elicitation: { schema: ElicitationRequestViewSchema },
    elicitationCancelled: { schema: ElicitationCancelledSchema },
  },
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
    refreshAgent: {
      input: z.strictObject({ id: z.string() }),
      output: MutationResultSchema,
    },
    setDefaultMode: {
      input: z.strictObject({ revision: RevisionSchema, id: z.string(), defaultMode: z.string() }),
      output: MutationResultSchema,
    },
    setLogLevel: {
      input: z.strictObject({ revision: RevisionSchema, logLevel: z.enum(LOG_LEVELS) }),
      output: MutationResultSchema,
    },
    listTasks: {
      input: z.strictObject({ sessionID: z.string() }),
      output: z.strictObject({ tasks: z.array(TaskSummarySchema) }),
    },
    stopTask: {
      input: z.strictObject({ taskID: z.string() }),
      output: MutationResultSchema,
    },
    pendingElicitations: {
      input: z.strictObject({ sessionID: z.string().optional() }),
      output: z.strictObject({ requests: z.array(ElicitationRequestViewSchema) }),
    },
    settleElicitation: {
      input: z.strictObject({
        requestID: z.string(),
        formID: z.string(),
        action: z.enum(["accept", "cancel", "decline"]),
        content: z.record(z.string(), z.unknown()).optional(),
      }),
      output: MutationResultSchema,
    },
  },
});
