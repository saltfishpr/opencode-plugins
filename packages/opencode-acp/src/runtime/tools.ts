import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";
import type { AgentConfig } from "../config.js";
import type { AgentCatalogService, AgentProbeResult } from "./catalog.js";
import type { TaskManager } from "./task-manager.js";

const AcpAgentsInputSchema = z.object({
  agent: z
    .string()
    .optional()
    .describe("Optional ACP agent ID to inspect; automatically probes models and thinking levels."),
  probe: z
    .boolean()
    .optional()
    .describe("When true, probes enabled agents for supported models and thinking levels (cached). Defaults to false."),
  refresh: z.boolean().optional().describe("When true, bypasses the probe cache and re-probes."),
});

const AcpDelegateInputSchema = z.object({
  agent: z.string().optional().describe("Target ACP agent ID (required when starting a new task)."),
  task_id: z.string().optional().describe("Existing task ID to send a follow-up prompt to the same ACP session."),
  prompt: z.string().min(1).describe("Task instruction or follow-up message for the ACP agent."),
  title: z.string().optional().describe("Short human-readable task title (used when starting a new task)."),
  model: z.string().optional().describe("Optional model ID from acp_agents probe output."),
  thinking_level: z.string().optional().describe("Optional thinking level ID from acp_agents probe output."),
});

export interface RegisterAcpToolsDeps {
  readonly getAgents: () => Promise<readonly AgentConfig[]>;
  readonly catalog: AgentCatalogService;
  readonly taskManager: TaskManager;
}

function formatProbeForTool(probe: AgentProbeResult) {
  return {
    probed_at: new Date(probe.probedAt).toISOString(),
    default_model: probe.defaultModel,
    default_thinking_level: probe.defaultThinkingLevel,
    default_mode: probe.defaultMode,
    models: probe.models.map((model) => ({
      id: model.id,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
      thinking_levels: model.thinkingLevels.map((level) => ({
        id: level.id,
        name: level.name,
        ...(level.description ? { description: level.description } : {}),
      })),
      default_thinking_level: model.defaultThinkingLevel,
    })),
    ...(probe.modes.length > 0
      ? {
          modes: probe.modes.map((mode) => ({
            id: mode.id,
            name: mode.name,
            ...(mode.description ? { description: mode.description } : {}),
          })),
        }
      : {}),
    ...(probe.agentInfo ? { agent_info: probe.agentInfo } : {}),
    ...(probe.capabilities ? { capabilities: probe.capabilities } : {}),
    ...(probe.note ? { note: probe.note } : {}),
    ...(probe.error ? { error: probe.error } : {}),
  };
}

function formatStaticAgent(agent: AgentConfig, cached: AgentProbeResult | undefined) {
  return {
    id: agent.id,
    name: agent.name,
    enabled: agent.enabled,
    defaultMode: agent.defaultMode || null,
    cached: cached !== undefined,
    ...(cached !== undefined ? { probe: formatProbeForTool(cached) } : {}),
  };
}

/** Registers the built-in `acp_agents` and `acp_delegate` server tools for a location. */
export async function registerAcpTools(ctx: Plugin.Context, deps: RegisterAcpToolsDeps): Promise<Registration> {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "acp_agents",
      description:
        "List configured external ACP agents. By default returns static configuration without launching agent processes. Pass `agent` or `probe: true` to probe available models and per-model thinking levels (cached).",
      input: AcpAgentsInputSchema,
      options: { codemode: false },
      execute: async (input) => {
        const agents = await deps.getAgents();
        const refresh = input.refresh === true;

        if (input.agent !== undefined && input.agent.trim().length > 0) {
          const targetId = input.agent.trim();
          const target = agents.find((entry) => entry.id === targetId);
          if (target === undefined) {
            const available = agents.map((entry) => entry.id);
            throw new Error(
              available.length > 0
                ? `Unknown ACP agent "${targetId}". Configured agents: ${available.join(", ")}.`
                : `Unknown ACP agent "${targetId}". No ACP agents are currently configured.`,
            );
          }

          if (!target.enabled) {
            return {
              content: JSON.stringify(
                {
                  agent: {
                    id: target.id,
                    name: target.name,
                    enabled: false,
                    defaultMode: target.defaultMode || null,
                    note: "Agent is disabled and was not probed.",
                  },
                },
                null,
                2,
              ),
            };
          }

          const wasCached = !refresh && deps.catalog.getCached(target) !== undefined;
          const probe = await deps.catalog.probe(target, { refresh });
          return {
            content: JSON.stringify(
              {
                agent: {
                  id: target.id,
                  name: target.name,
                  enabled: target.enabled,
                  defaultMode: target.defaultMode || null,
                  cached: wasCached,
                  probe: formatProbeForTool(probe),
                },
              },
              null,
              2,
            ),
          };
        }

        if (input.probe === true) {
          const entries = await Promise.all(
            agents.map(async (agent) => {
              if (!agent.enabled) {
                return {
                  id: agent.id,
                  name: agent.name,
                  enabled: false,
                  defaultMode: agent.defaultMode || null,
                  note: "Agent is disabled and was not probed.",
                };
              }
              const wasCached = !refresh && deps.catalog.getCached(agent) !== undefined;
              const probe = await deps.catalog.probe(agent, { refresh });
              return {
                id: agent.id,
                name: agent.name,
                enabled: agent.enabled,
                defaultMode: agent.defaultMode || null,
                cached: wasCached,
                probe: formatProbeForTool(probe),
              };
            }),
          );

          return {
            content: JSON.stringify({ agents: entries }, null, 2),
          };
        }

        return {
          content: JSON.stringify(
            {
              agents: agents.map((agent) => formatStaticAgent(agent, deps.catalog.getCached(agent))),
            },
            null,
            2,
          ),
        };
      },
    });

    editor.add({
      name: "acp_delegate",
      description:
        "Delegate a task asynchronously to a configured external ACP agent, or send a follow-up prompt to an existing task by `task_id`. Returns immediately with a `task_id`; results are queued back to this session automatically when the task finishes.",
      input: AcpDelegateInputSchema,
      options: { codemode: false },
      execute: async (input, toolCtx) => {
        // Intentionally avoid reading or spreading `toolCtx.signal`: accessing it opts into cooperative stop.
        const result = await deps.taskManager.delegate(input, {
          sessionID: toolCtx.sessionID,
          agent: toolCtx.agent,
          messageID: toolCtx.messageID,
          callID: toolCtx.id,
        });

        return {
          content: JSON.stringify(
            {
              task_id: result.task.id,
              status: result.task.status,
              agent: result.task.agentId,
              agent_name: result.task.agentName,
              title: result.task.title,
              follow_up: result.isFollowUp,
              message:
                "ACP task started in the background. Its result will be queued back to this session automatically when it finishes.",
            },
            null,
            2,
          ),
          metadata: {
            taskId: result.task.id,
            agentId: result.task.agentId,
            status: result.task.status,
          },
        };
      },
    });
  });
}
