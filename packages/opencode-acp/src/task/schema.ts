import { z } from "zod";

export const TASK_STATUSES = [
  "starting",
  "running",
  "waiting_approval",
  "waiting_input",
  "stopping",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = (typeof TASK_STATUSES)[number];

const BaseTaskFields = {
  taskID: z.string(),
  sessionID: z.string(),
  directory: z.string(),
  agentID: z.string(),
  agentName: z.string(),
  title: z.string(),
  status: TaskStatusSchema,
  model: z.string().optional(),
  thinking: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int().nonnegative(),
};

export const TaskSummarySchema = z.strictObject(BaseTaskFields);
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

export const TaskRecordSchema = z.strictObject({
  ...BaseTaskFields,
  acpSessionID: z.string(),
  instruction: z.string(),
  result: z.string().optional(),
  error: z.string().optional(),
  runID: z.string(),
  deliveredAt: z.number().optional(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const TaskChangedSchema = z.strictObject({
  taskID: z.string(),
  sessionID: z.string(),
  directory: z.string(),
  status: TaskStatusSchema,
  revision: z.number().int().nonnegative(),
});
export type TaskChanged = z.infer<typeof TaskChangedSchema>;

export function isTerminal(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

export function isActive(status: TaskStatus): boolean {
  return !isTerminal(status);
}

export function toSummary(record: TaskRecord): TaskSummary {
  return {
    taskID: record.taskID,
    sessionID: record.sessionID,
    directory: record.directory,
    agentID: record.agentID,
    agentName: record.agentName,
    title: record.title,
    status: record.status,
    ...(record.model === undefined ? {} : { model: record.model }),
    ...(record.thinking === undefined ? {} : { thinking: record.thinking }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision,
  };
}
