import type { AgentInput } from "../types";

export const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

export const PRESETS: readonly AgentInput[] = [
  { id: "agy", name: "Antigravity", command: "agy", args: ["acp", "--process-per-session"], env: {} },
];
