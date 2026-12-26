import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { z } from "zod";

import type { AgentConfig } from "../config.js";
import type { SessionKind } from "../location.js";
import type { AgentCatalogService, AgentProbeResult } from "./catalog.js";
import type { TaskManager } from "./task-manager.js";

const ACP_NAMESPACE = "acp";
const ACP_AGENTS_TOOL_NAME = `${ACP_NAMESPACE}_agents`;
const ACP_DELEGATE_TOOL_NAME = `${ACP_NAMESPACE}_delegate`;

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
  task_id: z
    .string()
    .optional()
    .describe(
      "Existing task ID to send a follow-up prompt to the same ACP session, or to interrupt and redirect a currently running task.",
    ),
  prompt: z.string().min(1).describe("Task instruction or follow-up message for the ACP agent."),
  title: z.string().optional().describe("Short human-readable task title (used when starting a new task)."),
  model: z
    .string()
    .optional()
    .describe(
      "Optional model ID; only set when needed or explicitly requested. Do not guess IDs—inspect supported values with `acp_agents({ agent })` first.",
    ),
  thinking_level: z
    .string()
    .optional()
    .describe(
      "Optional thinking level ID; only set when needed or explicitly requested. Do not guess IDs—inspect supported values with `acp_agents({ agent })` first.",
    ),
  mailbox: z
    .boolean()
    .optional()
    .describe(
      "When true, allocate an opencode-mailbox address and inject the local HTTP MCP mailbox server for this new ACP task.",
    ),
});

export interface RegisterAcpToolsDeps {
  readonly getSessionKind: (sessionID: string) => Promise<SessionKind>;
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

function formatDisabledAgent(agent: AgentConfig) {
  return {
    id: agent.id,
    name: agent.name,
    enabled: false,
    defaultMode: agent.defaultMode || null,
    note: "Agent is disabled and was not probed.",
  };
}

function formatProbedAgent(agent: AgentConfig, cached: boolean, probe: AgentProbeResult) {
  return {
    id: agent.id,
    name: agent.name,
    enabled: agent.enabled,
    defaultMode: agent.defaultMode || null,
    cached,
    probe: formatProbeForTool(probe),
  };
}

function formatAvailableAgentsSuffix(agents: readonly AgentConfig[]): string {
  const enabled = agents.filter((agent) => agent.enabled).sort((a, b) => a.id.localeCompare(b.id));
  if (enabled.length === 0) {
    return "\n\nNo ACP agents are currently enabled. Ask the user to configure or enable an ACP agent in ACP settings before delegating.";
  }

  const lines = enabled.map((agent) => {
    const mode = agent.defaultMode.trim();
    return mode.length > 0 ? `- ${agent.id}: ${agent.name} (default mode: ${mode})` : `- ${agent.id}: ${agent.name}`;
  });
  return `\n\nAvailable ACP agents (pass \`agent\` ID directly; call \`acp_agents({ agent })\` only when you need to inspect supported \`model\` / \`thinking_level\` IDs):\n${lines.join("\n")}`;
}

async function disposeRegistrations(registrations: readonly Registration[]): Promise<void> {
  const errors: unknown[] = [];
  for (const registration of registrations) {
    try {
      await registration.dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `Could not dispose ACP tool registrations: ${errors.map(String).join(", ")}`);
  }
}

/** Registers the built-in `acp_agents` and `acp_delegate` server tools and context hooks for a location. */
export async function registerAcpTools(ctx: Plugin.Context, deps: RegisterAcpToolsDeps): Promise<Registration> {
  const registrations: Registration[] = [];

  try {
    registrations.push(
      await ctx.tool.transform((editor) => {
        editor.namespace({
          name: ACP_NAMESPACE,
          description:
            "Native OpenCode tools for external ACP agents: inspect configured agents and their models (`acp_agents`), and delegate tasks asynchronously (`acp_delegate`).",
        });

        editor.add({
          name: "agents",
          description:
            "List configured external ACP agents. By default returns static configuration without launching agent processes. Pass `agent` or `probe: true` to probe available models and per-model thinking levels (cached).",
          input: AcpAgentsInputSchema,
          options: { namespace: ACP_NAMESPACE, codemode: false },
          execute: async (input, toolCtx) => {
            if ((await deps.getSessionKind(toolCtx.sessionID)) !== "primary") {
              throw new Error("ACP tools are available only in primary sessions.");
            }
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
                  content: JSON.stringify({ agent: formatDisabledAgent(target) }, null, 2),
                };
              }

              const wasCached = !refresh && deps.catalog.getCached(target) !== undefined;
              const probe = await deps.catalog.probe(target, { refresh });
              return {
                content: JSON.stringify({ agent: formatProbedAgent(target, wasCached, probe) }, null, 2),
              };
            }

            if (input.probe === true) {
              const entries = await Promise.all(
                agents.map(async (agent) => {
                  if (!agent.enabled) {
                    return formatDisabledAgent(agent);
                  }
                  const wasCached = !refresh && deps.catalog.getCached(agent) !== undefined;
                  const probe = await deps.catalog.probe(agent, { refresh });
                  return formatProbedAgent(agent, wasCached, probe);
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
          name: "delegate",
          description:
            'Delegate a task asynchronously to a configured external ACP agent, or send a follow-up prompt to an existing task by `task_id` (passing an active `task_id` interrupts the in-flight turn and redirects the task). New tasks start with fresh context—include all relevant context, file paths, and instructions when `task_id` is omitted. Set `mailbox: true` on a new task to allocate an opencode-mailbox address and configure the local HTTP MCP mailbox server. Returns immediately with a `task_id`; a `<background-result type="acp" task_id="...">` message is delivered back to this session automatically when the task finishes. Keep working on non-overlapping tasks, or briefly tell the user what you launched and end your response. Do not sleep, poll, or proactively check on the task\'s progress.',
          input: AcpDelegateInputSchema,
          options: { namespace: ACP_NAMESPACE, codemode: false },
          execute: async (input, toolCtx) => {
            // Intentionally avoid reading or spreading `toolCtx.signal`: accessing it opts into cooperative stop.
            const result = await deps.taskManager.delegate(input, {
              sessionID: toolCtx.sessionID,
              agent: toolCtx.agent,
              messageID: toolCtx.messageID,
              callID: toolCtx.id,
            });

            const message = result.steered
              ? [
                  `ACP task is being redirected in the background (task_id: ${result.task.id}). The in-flight turn was cancelled and your follow-up will run next. You will receive a <background-result type="acp" task_id="${result.task.id}"> message automatically when it finishes.`,
                  "DO NOT sleep, poll, proactively check on its progress, or duplicate this task's work.",
                  "Work on non-overlapping tasks, or briefly tell the user what you updated and end your response.",
                ].join("\n")
              : [
                  `ACP task is running in the background (task_id: ${result.task.id}). You will receive a <background-result type="acp" task_id="${result.task.id}"> message automatically when it finishes.`,
                  "DO NOT sleep, poll, proactively check on its progress, or duplicate this task's work.",
                  "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
                ].join("\n");

            return {
              content: JSON.stringify(
                {
                  task_id: result.task.id,
                  status: result.task.status,
                  agent: result.task.agentId,
                  agent_name: result.task.agentName,
                  title: result.task.title,
                  follow_up: result.isFollowUp,
                  steered: result.steered,
                  warning: result.warning,
                  message,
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
      }),
    );

    // `/context` estimates usage without running the context hook, so it can still list tools removed from model requests.
    const prepareSessionTools = async (
      event: SessionContext,
      options: { cleanupLegacyInstructions?: boolean; compaction?: boolean } = {},
    ): Promise<void> => {
      if (options.compaction === true) {
        deps.taskManager.markCompactionRequested(event.sessionID);
      }
      const kind = await deps.getSessionKind(event.sessionID);
      if (options.cleanupLegacyInstructions && kind !== "unknown") {
        deps.taskManager.cleanupLegacyTaskInstructions(event.sessionID);
      }
      if (kind !== "primary") {
        delete event.tools[ACP_AGENTS_TOOL_NAME];
        delete event.tools[ACP_DELEGATE_TOOL_NAME];
        return;
      }
      const tool = event.tools[ACP_DELEGATE_TOOL_NAME];
      if (tool === undefined) return;
      const agents = await deps.getAgents();
      tool.description = `${tool.description}${formatAvailableAgentsSuffix(agents)}`;
    };

    registrations.push(
      await ctx.session.hook("context", (event) => prepareSessionTools(event, { cleanupLegacyInstructions: true })),
    );
    registrations.push(
      await ctx.session.hook("compaction", (event) => prepareSessionTools(event, { compaction: true })),
    );
    registrations.push(await ctx.session.hook("generate", prepareSessionTools));
    registrations.push(
      await ctx.session.hook("experimental.step", async (event) => {
        const text = await deps.taskManager.takeTaskContextMessage(event.sessionID);
        if (text !== null) {
          event.messages.push({ text, metadata: { source: "acp-tasks" } });
        }
      }),
    );
  } catch (error) {
    await disposeRegistrations(registrations).catch(() => {});
    throw error;
  }

  return {
    dispose: () => disposeRegistrations(registrations),
  };
}
