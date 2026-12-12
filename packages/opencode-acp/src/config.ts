import { z } from "zod";

import { LOG_LEVELS } from "./log.js";
import { AGENT_ID } from "./rpc.js";

export const PLUGIN_ID = "opencode-acp";

const LogLevelSchema = z.enum(LOG_LEVELS);

const AgentConfigSchema = z
  .object({
    id: z.string().regex(AGENT_ID),
    name: z.string(),
    command: z.string(),
    args: z.array(z.string()).readonly(),
    env: z.record(z.string(), z.string()).readonly(),
    enabled: z.boolean(),
    /** Mode a new ACP session starts in; empty keeps the agent's own default. */
    defaultMode: z.string().default(""),
  })
  .readonly();

export const ConfigSchema = z
  .object({
    revision: z.int().nonnegative(),
    agents: z.array(AgentConfigSchema).readonly(),
    logLevel: LogLevelSchema,
  })
  .readonly();

/** The agent ID is persisted in provider selections. */
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type Config = z.infer<typeof ConfigSchema>;

export const EMPTY_CONFIG: Config = {
  revision: 0,
  agents: [],
  logLevel: "info",
};
