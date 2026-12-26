export const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

export const LOG_LEVELS = ["silent", "error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const TASK_STATUSES = ["running", "waiting_permission", "completed", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export function isTaskActive(status: TaskStatus): boolean {
  return status === "running" || status === "waiting_permission";
}

export interface AgentPreset {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | null>>;
}

export const PRESETS = [
  { id: "agy", name: "Antigravity", command: "agy", args: ["acp", "--process-per-session"], env: {} },
] as const satisfies readonly AgentPreset[];
