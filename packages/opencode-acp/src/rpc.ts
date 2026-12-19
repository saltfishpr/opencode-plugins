import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

import { LOG_LEVELS } from "./log.js";

export const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

/** Optimistic-concurrency / monotonic revision counter shared by settings views and timeline snapshots. */
const RevisionSchema = z.number().int().min(0);
const SeqSchema = z.number().int().min(1);
const TurnSchema = z.number().int().min(0);
const MetaSchema = z.record(z.string(), z.unknown()).readonly();

export const TaskStatusSchema = z.enum(["running", "waiting_permission", "completed", "failed", "cancelled"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export function isTaskActive(status: TaskStatus): boolean {
  return status === "running" || status === "waiting_permission";
}

export const UsageSummarySchema = z
  .strictObject({
    used: z.number().int().min(0),
    size: z.number().int().min(0),
    cost: z.strictObject({ amount: z.number(), currency: z.string() }).nullable(),
  })
  .readonly();
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const TaskSummarySchema = z.strictObject({
  id: z.string(),
  opencodeSessionId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  acpSessionId: z.string().nullable(),
  title: z.string(),
  model: z.string().nullable(),
  thinkingLevel: z.string().nullable(),
  status: TaskStatusSchema,
  pendingPermissions: z.number().int().min(0),
  error: z.string().nullable(),
  // Optional so records written by older plugin versions and responses from older servers stay readable.
  usage: UsageSummarySchema.nullish(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().optional(),
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

const AnnotationsSchema = z
  .object({
    audience: z.array(z.string()).readonly().nullish(),
    lastModified: z.string().nullish(),
    priority: z.number().nullish(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();

const TextResourceContentsSchema = z
  .object({
    uri: z.string(),
    text: z.string(),
    mimeType: z.string().nullish(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();

const BlobResourceContentsSchema = z
  .object({
    uri: z.string(),
    blob: z.string(),
    mimeType: z.string().nullish(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();

const EmbeddedResourceResourceSchema = z.union([TextResourceContentsSchema, BlobResourceContentsSchema]);

export const ContentBlockSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      text: z.string(),
      annotations: AnnotationsSchema.nullish(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("image"),
      data: z.string(),
      mimeType: z.string(),
      uri: z.string().nullish(),
      annotations: AnnotationsSchema.nullish(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("audio"),
      data: z.string(),
      mimeType: z.string(),
      annotations: AnnotationsSchema.nullish(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("resource_link"),
      name: z.string(),
      uri: z.string(),
      title: z.string().nullish(),
      description: z.string().nullish(),
      mimeType: z.string().nullish(),
      size: z.number().nullish(),
      annotations: AnnotationsSchema.nullish(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("resource"),
      resource: EmbeddedResourceResourceSchema,
      annotations: AnnotationsSchema.nullish(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
]);
export type ContentBlockDto = z.infer<typeof ContentBlockSchema>;

export const DiffSchema = z
  .object({
    path: z.string(),
    oldText: z.string().nullish(),
    newText: z.string(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();
export type DiffDto = z.infer<typeof DiffSchema>;

export const TerminalSchema = z
  .object({
    terminalId: z.string(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();
export type TerminalDto = z.infer<typeof TerminalSchema>;

export const SessionReferenceSchema = z
  .object({
    sessionId: z.string(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();
export type SessionReferenceDto = z.infer<typeof SessionReferenceSchema>;

export const ToolCallContentSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("content"),
      content: ContentBlockSchema,
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("diff"),
      path: z.string(),
      oldText: z.string().nullish(),
      newText: z.string(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("terminal"),
      terminalId: z.string(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
  z
    .object({
      type: z.literal("session"),
      sessionId: z.string(),
      _meta: MetaSchema.nullish(),
    })
    .readonly(),
]);
export type ToolCallContentDto = z.infer<typeof ToolCallContentSchema>;

export const ToolCallLocationSchema = z
  .object({
    path: z.string(),
    line: z.number().nullish(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();
export type ToolCallLocationDto = z.infer<typeof ToolCallLocationSchema>;

export const PlanEntrySchema = z
  .object({
    content: z.string(),
    priority: z.string(),
    status: z.string(),
    _meta: MetaSchema.nullish(),
  })
  .readonly();
export type PlanEntryDto = z.infer<typeof PlanEntrySchema>;

export const TimelinePlanDataSchema = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("items"),
      entries: z.array(PlanEntrySchema).readonly(),
    })
    .readonly(),
  z
    .strictObject({
      type: z.literal("markdown"),
      content: z.string(),
      path: z.string().nullable(),
    })
    .readonly(),
]);
export type TimelinePlanDataDto = z.infer<typeof TimelinePlanDataSchema>;

export const TimelineUserMessageItemSchema = z
  .strictObject({
    type: z.literal("user_message"),
    seq: SeqSchema,
    turn: TurnSchema,
    messageId: z.string().nullable(),
    content: z.array(ContentBlockSchema).readonly(),
    text: z.string(),
    optimistic: z.boolean(),
  })
  .readonly();
export type TimelineUserMessageItemDto = z.infer<typeof TimelineUserMessageItemSchema>;

export const TimelineAgentMessageItemSchema = z
  .strictObject({
    type: z.literal("agent_message"),
    seq: SeqSchema,
    turn: TurnSchema,
    messageId: z.string().nullable(),
    content: z.array(ContentBlockSchema).readonly(),
    text: z.string(),
  })
  .readonly();
export type TimelineAgentMessageItemDto = z.infer<typeof TimelineAgentMessageItemSchema>;

export const TimelineAgentThoughtItemSchema = z
  .strictObject({
    type: z.literal("agent_thought"),
    seq: SeqSchema,
    turn: TurnSchema,
    messageId: z.string().nullable(),
    content: z.array(ContentBlockSchema).readonly(),
    text: z.string(),
  })
  .readonly();
export type TimelineAgentThoughtItemDto = z.infer<typeof TimelineAgentThoughtItemSchema>;

export const TimelineSessionMessageItemSchema = z
  .strictObject({
    type: z.literal("session_message"),
    seq: SeqSchema,
    turn: TurnSchema,
    messageId: z.string(),
    senderSessionId: z.string().nullable(),
    recipientSessionId: z.string().nullable(),
    senderMessageId: z.string().nullable(),
    recipientMessageId: z.string().nullable(),
    content: z.array(ContentBlockSchema).readonly(),
    text: z.string(),
  })
  .readonly();
export type TimelineSessionMessageItemDto = z.infer<typeof TimelineSessionMessageItemSchema>;

export const TimelineToolCallItemSchema = z
  .strictObject({
    type: z.literal("tool_call"),
    seq: SeqSchema,
    turn: TurnSchema,
    toolCallId: z.string(),
    title: z.string().nullable(),
    name: z.string().nullable(),
    kind: z.string().nullable(),
    status: z.string().nullable(),
    content: z.array(ToolCallContentSchema).readonly(),
    locations: z.array(ToolCallLocationSchema).readonly(),
    rawInput: z.unknown().optional(),
    rawOutput: z.unknown().optional(),
    diffs: z.array(DiffSchema).readonly(),
    terminals: z.array(TerminalSchema).readonly(),
    sessions: z.array(SessionReferenceSchema).readonly(),
  })
  .readonly();
export type TimelineToolCallItemDto = z.infer<typeof TimelineToolCallItemSchema>;

export const TimelinePlanItemSchema = z
  .strictObject({
    type: z.literal("plan"),
    seq: SeqSchema,
    turn: TurnSchema,
    planId: z.string().nullable(),
    plan: TimelinePlanDataSchema,
  })
  .readonly();
export type TimelinePlanItemDto = z.infer<typeof TimelinePlanItemSchema>;

export const TimelineCompactionItemSchema = z
  .strictObject({
    type: z.literal("compaction"),
    seq: SeqSchema,
    turn: TurnSchema,
    compactionId: z.string(),
    status: z.string(),
    summary: z.array(ContentBlockSchema).readonly().nullable(),
    summaryText: z.string(),
    error: z.string().nullable(),
  })
  .readonly();
export type TimelineCompactionItemDto = z.infer<typeof TimelineCompactionItemSchema>;

export const TimelineItemSchema = z.discriminatedUnion("type", [
  TimelineUserMessageItemSchema,
  TimelineAgentMessageItemSchema,
  TimelineAgentThoughtItemSchema,
  TimelineSessionMessageItemSchema,
  TimelineToolCallItemSchema,
  TimelinePlanItemSchema,
  TimelineCompactionItemSchema,
]);
export type TimelineItemDto = z.infer<typeof TimelineItemSchema>;

export const TimelineSnapshotDtoSchema = z
  .strictObject({
    taskId: z.string(),
    epoch: z.string(),
    revision: RevisionSchema,
    currentTurn: TurnSchema,
    items: z.array(TimelineItemSchema).readonly(),
    loadedFromAgent: z.boolean(),
  })
  .readonly();
export type TimelineSnapshotDto = z.infer<typeof TimelineSnapshotDtoSchema>;

export const TimelineDeltaItemTypeSchema = z.enum([
  "user_message",
  "agent_message",
  "agent_thought",
  "session_message",
  "compaction",
]);
export type TimelineDeltaItemTypeDto = z.infer<typeof TimelineDeltaItemTypeSchema>;

export const TimelineRemoveItemTypeSchema = z.enum(["plan", "user_message"]);
export type TimelineRemoveItemTypeDto = z.infer<typeof TimelineRemoveItemTypeSchema>;

export const TimelinePatchOpSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("append"),
      item: TimelineItemSchema,
    })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("delta"),
      seq: SeqSchema,
      turn: TurnSchema,
      itemType: TimelineDeltaItemTypeSchema,
      textDelta: z.string().optional(),
      block: ContentBlockSchema.optional(),
    })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("update"),
      item: TimelineItemSchema,
    })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("remove"),
      seq: SeqSchema,
      itemType: TimelineRemoveItemTypeSchema,
      planId: z.string().nullable().optional(),
    })
    .readonly(),
]);
export type TimelinePatchOp = z.infer<typeof TimelinePatchOpSchema>;

export const TimelinePatchEventSchema = z
  .strictObject({
    opencodeSessionId: z.string(),
    taskId: z.string(),
    epoch: z.string(),
    baseRevision: RevisionSchema.optional(),
    revision: RevisionSchema,
    ops: z.array(TimelinePatchOpSchema).readonly(),
  })
  .readonly();
export type TimelinePatchEvent = z.infer<typeof TimelinePatchEventSchema>;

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

const MutationResultSchema = z.strictObject({
  status: z.string(),
  field: z.string().optional(),
  settings: SettingsViewSchema.optional(),
});
export type MutationResult = z.infer<typeof MutationResultSchema>;

const TaskUpdatedEventSchema = z.strictObject({
  opencodeSessionId: z.string(),
  task: TaskSummarySchema,
});
export type TaskUpdatedEvent = z.infer<typeof TaskUpdatedEventSchema>;

const TaskRemovedEventSchema = z.strictObject({
  opencodeSessionId: z.string(),
  taskId: z.string(),
});
export type TaskRemovedEvent = z.infer<typeof TaskRemovedEventSchema>;

const ListTasksOutputSchema = z.strictObject({
  tasks: z.array(TaskSummarySchema),
});
export type ListTasksResult = z.infer<typeof ListTasksOutputSchema>;

const GetTaskTimelineOutputSchema = z.strictObject({
  task: TaskSummarySchema.nullable(),
  timeline: TimelineSnapshotDtoSchema.nullable(),
  error: z.string().optional(),
});
export type GetTaskTimelineResult = z.infer<typeof GetTaskTimelineOutputSchema>;

const StopTaskOutputSchema = z.strictObject({
  status: z.enum(["ok", "notFound", "notRunning"]),
});
export type StopTaskResult = z.infer<typeof StopTaskOutputSchema>;

export const ProbedModelSummarySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
});
export type ProbedModelSummary = z.infer<typeof ProbedModelSummarySchema>;

export const AgentInfoSummarySchema = z.strictObject({
  name: z.string(),
  version: z.string(),
  title: z.string().nullable(),
});
export type AgentInfoSummary = z.infer<typeof AgentInfoSummarySchema>;

export const ProbeAgentInputSchema = z.strictObject({
  id: z.string(),
  refresh: z.boolean().optional(),
});

export const ProbeAgentOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    agentId: z.string(),
    probedAt: z.number(),
    models: z.array(ProbedModelSummarySchema),
    defaultModel: z.string().nullable(),
    agentInfo: AgentInfoSummarySchema.nullable(),
  }),
  z.strictObject({
    status: z.literal("error"),
    agentId: z.string(),
    probedAt: z.number(),
    error: z.string(),
  }),
  z.strictObject({
    status: z.literal("disabled"),
    agentId: z.string(),
  }),
  z.strictObject({
    status: z.literal("notFound"),
    agentId: z.string(),
  }),
]);
export type ProbeAgentResult = z.infer<typeof ProbeAgentOutputSchema>;

export const PRESETS = [
  { id: "agy", name: "Antigravity", command: "agy", args: ["acp", "--process-per-session"], env: {} },
] as const satisfies readonly AgentInput[];

export const AcpRpc = Rpc.define({
  id: "acp",
  events: {
    taskUpdated: { schema: TaskUpdatedEventSchema },
    taskRemoved: { schema: TaskRemovedEventSchema },
    timelinePatch: { schema: TimelinePatchEventSchema },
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
    setLogLevel: {
      input: z.strictObject({ revision: RevisionSchema, logLevel: z.enum(LOG_LEVELS) }),
      output: MutationResultSchema,
    },
    listTasks: {
      input: z.strictObject({ sessionId: z.string() }),
      output: ListTasksOutputSchema,
    },
    getTaskTimeline: {
      input: z.strictObject({ sessionId: z.string(), taskId: z.string() }),
      output: GetTaskTimelineOutputSchema,
    },
    stopTask: {
      input: z.strictObject({ sessionId: z.string(), taskId: z.string() }),
      output: StopTaskOutputSchema,
    },
    probeAgent: {
      input: ProbeAgentInputSchema,
      output: ProbeAgentOutputSchema,
    },
  },
});
