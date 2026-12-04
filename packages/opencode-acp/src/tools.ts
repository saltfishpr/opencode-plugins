import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { AgentDescription, DelegateResult, TaskService } from "./runtime/tasks.js";
import { TaskStatusSchema, TaskSummarySchema } from "./runtime/task.js";

const ThoughtSchema = z.strictObject({ value: z.string(), name: z.string() });
const ModelSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  thoughts: z.array(ThoughtSchema),
});
const ModeSchema = z.strictObject({ value: z.string(), name: z.string() });

const AgentSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  status: z.enum(["disabled", "missing", "discovering", "ready", "failed"]),
  failure: z.string().optional(),
  models: z.array(ModelSchema),
  modes: z.array(ModeSchema),
  defaultMode: z.string().optional(),
});

const AgentsOutputSchema = z.strictObject({
  agents: z.array(AgentSchema),
  tasks: z.array(TaskSummarySchema),
});

const DelegateInputSchema = z.strictObject({
  agent: z.string().optional(),
  instruction: z.string().trim().min(1),
  taskID: z.string().optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
});

const DelegateOutputSchema = z.strictObject({
  taskID: z.string(),
  status: TaskStatusSchema,
  agent: z.string(),
  title: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  warning: z.string().optional(),
});

export const ACP_TOOL_NAMESPACE = "acp";

export async function registerTools(ctx: Plugin.Context, tasks: TaskService): Promise<{ dispose(): Promise<void> }> {
  return ctx.tool.transform((editor) => {
    editor.namespace({
      name: ACP_TOOL_NAMESPACE,
      description: "Delegate work to external ACP agents configured on this server.",
    });

    editor.add({
      name: "agents",
      description:
        "List the ACP agents configured on this server: availability, models, thinking levels, modes, and the ACP tasks already started in this session. Call this before acp_delegate when you need to choose a model.",
      input: z.strictObject({}),
      output: AgentsOutputSchema,
      options: { namespace: ACP_TOOL_NAMESPACE, codemode: true },
      execute: async (_input, context) => {
        const result = await tasks.describeAgents(context.sessionID);
        return { content: formatAgents(result.agents, result.tasks), output: result };
      },
    });

    editor.add({
      name: "delegate",
      description:
        "Run an instruction on an ACP agent in the background. Omit taskID for a new task. Pass taskID to follow up on an existing task; if it is still running, its current round is cancelled and the new instruction starts a new round. The call returns a task ID immediately; the final result arrives later as a queued background message.",
      input: DelegateInputSchema,
      output: DelegateOutputSchema,
      options: { namespace: ACP_TOOL_NAMESPACE, codemode: true },
      execute: async (input, context) => {
        try {
          const result = await tasks.delegate(input, context.sessionID, context.signal);
          return {
            content: formatDelegate(result),
            output: {
              taskID: result.task.taskID,
              status: result.task.status,
              agent: result.task.agentName,
              title: result.task.title,
              ...(result.task.model === undefined ? {} : { model: result.task.model }),
              ...(result.task.thinking === undefined ? {} : { thinking: result.task.thinking }),
              ...(result.warning === undefined ? {} : { warning: result.warning }),
            },
          };
        } catch (error) {
          return { content: `Could not start the ACP task: ${messageOf(error)}` };
        }
      },
    });
  });
}

function formatAgents(
  agents: readonly AgentDescription[],
  tasks: readonly { taskID: string; agentName: string; title: string; status: string }[],
): string {
  const lines: string[] = [];

  if (agents.length === 0) {
    lines.push("No ACP agents are configured on this server.");
  } else {
    lines.push("ACP agents on this server:");
    for (const agent of agents) {
      const detail =
        agent.status === "ready"
          ? agent.models.map((model) => {
              const thoughts = model.thoughts.map((thought) => thought.name || thought.value).join(", ");
              return thoughts.length === 0 ? model.name : `${model.name} [${thoughts}]`;
            })
          : [];
      const reason = agent.failure === undefined ? "" : ` (${agent.failure})`;
      lines.push(`- ${agent.name} (${agent.id}): ${agent.status}${reason}`);
      if (detail.length > 0) lines.push(`  Models: ${detail.join("; ")}`);
      if (agent.modes.length > 0) {
        lines.push(`  Modes: ${agent.modes.map((mode) => mode.name || mode.value).join(", ")}`);
      }
      if (agent.defaultMode !== undefined) lines.push(`  Default mode: ${agent.defaultMode}`);
    }
  }

  if (tasks.length > 0) {
    lines.push("", "ACP tasks in this session:");
    for (const task of tasks) {
      lines.push(`- ${task.taskID}: ${task.status} · ${task.agentName} · ${task.title}`);
    }
  }

  return lines.join("\n");
}

function formatDelegate(result: DelegateResult): string {
  const task = result.task;
  const lines = [
    `Started ACP task ${task.taskID} with ${task.agentName}: ${task.title}`,
    "It runs in the background. The result will arrive as a queued message in the owning conversation.",
    `Follow up with acp_delegate and taskID="${task.taskID}".`,
  ];
  if (result.warning !== undefined) lines.push(`Note: ${result.warning}`);
  return lines.join("\n");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
