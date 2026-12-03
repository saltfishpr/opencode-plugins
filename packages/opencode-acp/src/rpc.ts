import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { LOG_LEVELS } from "./log.js";

export const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

/** Optimistic-concurrency counter shared by the settings views and mutations. */
const RevisionSchema = z.number().int().min(0);

const MutationResultSchema = z.strictObject({
  status: z.enum(["ok", "conflict", "busy", "invalid", "duplicate", "notFound", "unsupported", "saveFailed"]),
  field: z.string().optional(),
});
export type MutationResult = z.infer<typeof MutationResultSchema>;

const EmptyInputSchema = z.strictObject({});
type EmptyInput = z.infer<typeof EmptyInputSchema>;

const AgentStatusSchema = z.enum(["disabled", "missing", "discovering", "ready", "failed"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

const AgentModeViewSchema = z.strictObject({
  value: z.string(),
  name: z.string(),
});
type AgentModeView = z.infer<typeof AgentModeViewSchema>;

const AgentViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  envKeys: z.array(z.string()),
  enabled: z.boolean(),
  status: AgentStatusSchema,
  modelCount: z.number().int(),
  failure: z.string(),
  modes: z.array(AgentModeViewSchema),
  defaultMode: z.string(),
});
export type AgentView = z.infer<typeof AgentViewSchema>;

const SettingsViewSchema = z.strictObject({
  revision: RevisionSchema,
  logLevel: z.enum(LOG_LEVELS),
  agents: z.array(AgentViewSchema),
});
export type SettingsView = z.infer<typeof SettingsViewSchema>;

const AgentInputSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  /** Null keeps the value already stored on the server. */
  env: z.record(z.string(), z.string().nullable()),
  /** Omitted keeps the value already stored on the server. */
  defaultMode: z.string().optional(),
});
export type AgentInput = z.infer<typeof AgentInputSchema>;

export const PRESETS = [
  { id: "acp-agy", name: "Antigravity", command: "agy", args: ["acp", "--process-per-session"], env: {} },
] as const satisfies readonly AgentInput[];

const SaveAgentInputSchema = z.strictObject({
  revision: RevisionSchema,
  create: z.boolean(),
  agent: AgentInputSchema,
});
export type SaveAgentInput = z.infer<typeof SaveAgentInputSchema>;

const SetEnabledInputSchema = z.strictObject({
  revision: RevisionSchema,
  id: z.string(),
  enabled: z.boolean(),
});
type SetEnabledInput = z.infer<typeof SetEnabledInputSchema>;

const AgentTargetInputSchema = z.strictObject({
  revision: RevisionSchema,
  id: z.string(),
});
type AgentTargetInput = z.infer<typeof AgentTargetInputSchema>;

const SetLogLevelInputSchema = z.strictObject({
  revision: RevisionSchema,
  logLevel: z.enum(LOG_LEVELS),
});
type SetLogLevelInput = z.infer<typeof SetLogLevelInputSchema>;

const SetDefaultModeInputSchema = z.strictObject({
  revision: RevisionSchema,
  id: z.string(),
  defaultMode: z.string(),
});
type SetDefaultModeInput = z.infer<typeof SetDefaultModeInputSchema>;

const ElicitationFieldOptionSchema = z.strictObject({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
type ElicitationFieldOption = z.infer<typeof ElicitationFieldOptionSchema>;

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
  agentName: z.string(),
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
type ElicitationCancelled = z.infer<typeof ElicitationCancelledSchema>;

const SettleElicitationInputSchema = z.strictObject({
  requestID: z.string(),
  formID: z.string(),
  action: z.enum(["accept", "cancel", "decline"]),
  content: z.record(z.string(), z.unknown()).optional(),
});
type SettleElicitationInput = z.infer<typeof SettleElicitationInputSchema>;

const PendingElicitationsInputSchema = z.strictObject({
  sessionID: z.string().optional(),
});
type PendingElicitationsInput = z.infer<typeof PendingElicitationsInputSchema>;

const PendingElicitationsViewSchema = z.strictObject({
  requests: z.array(ElicitationRequestViewSchema),
});
type PendingElicitationsView = z.infer<typeof PendingElicitationsViewSchema>;

const SessionStateStatusSchema = z.enum(["unbound", "connecting", "ready", "readonly", "incomplete", "unavailable"]);

const SessionOptionValueViewSchema = z.strictObject({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
});
type SessionOptionValueView = z.infer<typeof SessionOptionValueViewSchema>;

const SessionOptionViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.enum(["select", "boolean"]),
  current: z.union([z.string(), z.boolean()]),
  values: z.array(SessionOptionValueViewSchema).optional(),
});
export type SessionOptionView = z.infer<typeof SessionOptionViewSchema>;

const SessionStateViewSchema = z.strictObject({
  sessionID: z.string(),
  status: SessionStateStatusSchema,
  agentID: z.string().optional(),
  agentName: z.string().optional(),
  acpSessionID: z.string().optional(),
  cwd: z.string().optional(),
  reason: z.string().optional(),
  options: z.array(SessionOptionViewSchema),
});
export type SessionStateView = z.infer<typeof SessionStateViewSchema>;

const SessionTargetInputSchema = z.strictObject({ sessionID: z.string() });
type SessionTargetInput = z.infer<typeof SessionTargetInputSchema>;

const SetSessionOptionInputSchema = z.strictObject({
  sessionID: z.string(),
  configID: z.string(),
  value: z.union([z.string(), z.boolean()]),
});
type SetSessionOptionInput = z.infer<typeof SetSessionOptionInputSchema>;

const SessionStateChangedSchema = z.strictObject({
  sessionID: z.string(),
  state: SessionStateViewSchema,
});

export const AcpRpc = Rpc.define({
  id: "acp",
  events: {
    elicitation: { schema: ElicitationRequestViewSchema },
    elicitationCancelled: { schema: ElicitationCancelledSchema },
    sessionStateChanged: { schema: SessionStateChangedSchema },
  },
  methods: {
    settings: { input: EmptyInputSchema, output: SettingsViewSchema },
    saveAgent: { input: SaveAgentInputSchema, output: MutationResultSchema },
    setEnabled: { input: SetEnabledInputSchema, output: MutationResultSchema },
    removeAgent: { input: AgentTargetInputSchema, output: MutationResultSchema },
    retryAgent: { input: AgentTargetInputSchema, output: MutationResultSchema },
    setDefaultMode: { input: SetDefaultModeInputSchema, output: MutationResultSchema },
    setLogLevel: { input: SetLogLevelInputSchema, output: MutationResultSchema },
    settleElicitation: { input: SettleElicitationInputSchema, output: MutationResultSchema },
    pendingElicitations: { input: PendingElicitationsInputSchema, output: PendingElicitationsViewSchema },
    ensureSession: { input: SessionTargetInputSchema, output: SessionStateViewSchema },
    sessionState: { input: SessionTargetInputSchema, output: SessionStateViewSchema },
    setSessionOption: { input: SetSessionOptionInputSchema, output: SessionStateViewSchema },
  },
});
