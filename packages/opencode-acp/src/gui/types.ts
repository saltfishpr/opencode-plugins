import type { SettingsView, TaskSummary, TimelinePatchEvent, TimelineSnapshotDto } from "../rpc";

export type {
  AgentInfoSummary,
  AgentInput,
  AgentView,
  ContentBlockDto,
  DiffDto,
  GetTaskTimelineResult,
  ListTasksResult,
  MutationResult,
  PlanEntryDto,
  ProbeAgentResult,
  ProbedModelSummary,
  SessionReferenceDto,
  SettingsView,
  StopTaskResult,
  TaskRemovedEvent,
  TaskStatus,
  TaskSummary,
  TaskUpdatedEvent,
  TerminalDto,
  TimelineAgentMessageItemDto,
  TimelineAgentThoughtItemDto,
  TimelineCompactionItemDto,
  TimelineDeltaItemTypeDto,
  TimelineItemDto,
  TimelinePatchEvent,
  TimelinePatchOp,
  TimelinePlanDataDto,
  TimelinePlanItemDto,
  TimelineRemoveItemTypeDto,
  TimelineSessionMessageItemDto,
  TimelineSnapshotDto,
  TimelineToolCallItemDto,
  TimelineUserMessageItemDto,
  ToolCallContentDto,
  ToolCallLocationDto,
  UsageSummary,
} from "../rpc";

/** GUI-side timeline state before the first snapshot or patch establishes an epoch. */
export interface TimelineStateDto extends Omit<TimelineSnapshotDto, "epoch"> {
  readonly epoch: string | null;
}

export type LogLevel = SettingsView["logLevel"];

export type TaskListError = "unavailable" | "loadFailed";
export type TimelineHistoryState = "idle" | "loading" | "ready" | "error";

export interface SessionTarget {
  readonly serverId: string;
  readonly sessionId: string;
  readonly directory: string;
  readonly key: string;
}

export interface TimelineRecord {
  readonly taskId: string;
  readonly sessionKey: string;
  directory: string;
  state: TimelineStateDto;
  fetchedTask: TaskSummary | undefined;
  historyState: TimelineHistoryState;
  historyError: string | undefined;
  notFound: boolean;
  bufferedPatches: TimelinePatchEvent[];
  fetchGen: number;
}
