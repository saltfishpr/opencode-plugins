import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { AgentManager } from "./agents.js";
import type { Config } from "./config.js";
import type { AcpTaskManager, TaskInteractions } from "./tasks.js";

export interface ToolsDeps {
  readonly agents: AgentManager;
  readonly tasks: AcpTaskManager;
  readonly getConfig: () => Config;
  readonly interactions: TaskInteractions;
}

const AcpAgentsInput = z.object({});

const AcpDelegateInput = z.object({
  agent: z
    .string()
    .optional()
    .describe(
      "ACP agent ID to run the task (from `acp_agents`). Required when starting a new task; optional when continuing an existing taskID.",
    ),
  description: z
    .string()
    .optional()
    .describe("Short 3-5 word label for the task, displayed to the user in the ACP Tasks pill."),
  prompt: z.string().min(1).describe("The task instructions, or follow-up/steering instructions when passing taskID."),
  taskID: z
    .string()
    .optional()
    .describe(
      "Existing ACP task ID to continue or steer. Omit to start a new background ACP task. Passing a running taskID cancels its current round and starts a new round with your updated instructions.",
    ),
  model: z.string().optional().describe("Optional ACP model ID offered by the chosen agent (from `acp_agents`)."),
  thought: z.string().optional().describe("Optional thinking level supported by the chosen model."),
  mode: z.string().optional().describe("Optional ACP session mode offered by the chosen agent."),
});

const DELEGATE_DESCRIPTION = [
  "Delegates a task to an external ACP agent running in the background (ACP Task).",
  'ACP Tasks always run in the background: the call returns immediately with a taskID, and you will receive a `<background-result kind="acp_task">` message when the task finishes (queued without interrupting your current turn).',
  "Do not sleep, poll, or duplicate the ACP Task's work. Continue with non-overlapping work or briefly tell the user what you launched and end your response.",
  "Each new task starts in its own fresh ACP session, so include all relevant context and file paths when you omit taskID.",
  "Pass the returned taskID to send follow-ups to a finished task or to steer a running task with updated instructions.",
].join("\n");

export async function registerTools(ctx: Plugin.Context, deps: ToolsDeps) {
  const isAcpProviderID = (providerID: string): boolean => {
    const config = deps.getConfig();
    return config.agents.some((agent) => agent.id === providerID) || deps.agents.get(providerID) !== undefined;
  };

  const registrations = await Promise.all([
    ctx.tool.transform((editor) => {
      editor.add({
        name: "acp_agents",
        description:
          "Lists external ACP agents configured on the current server, their availability, models, modes, and any ACP tasks belonging to the current session.",
        input: AcpAgentsInput,
        options: { codemode: false },
        execute: async (_input, context) => {
          const config = deps.getConfig();
          const agents = config.agents.map((agent) => {
            const current = deps.agents.availability(agent);
            const entry = deps.agents.get(agent.id);
            const catalog = entry?.catalog;
            return {
              id: agent.id,
              name: agent.name,
              enabled: agent.enabled,
              status: current.phase === "running" ? "ready" : current.phase,
              ...(current.phase === "running" ? {} : { reason: current.reason }),
              defaultModel: catalog?.defaultModel,
              defaultMode: agent.defaultMode || catalog?.defaultMode || undefined,
              modes: (catalog?.modes ?? []).map((mode) => ({ value: mode.value, name: mode.name })),
              models: (catalog?.models ?? []).map((model) => ({
                id: model.id,
                name: model.name,
                thoughts: model.thoughts.map((t) => t.value),
              })),
            };
          });

          const tasks = deps.tasks.list(context.sessionID).map((task) => ({
            taskID: task.id,
            agent: task.agentID,
            description: task.description,
            status: task.status,
            round: task.round,
            ...(task.model === undefined ? {} : { model: task.model }),
            ...(task.mode === undefined ? {} : { mode: task.mode }),
          }));

          const payload = { agents, tasks };
          return {
            content: JSON.stringify(payload, null, 2),
          };
        },
      });

      editor.add({
        name: "acp_delegate",
        description: DELEGATE_DESCRIPTION,
        input: AcpDelegateInput,
        options: { codemode: false },
        execute: async (input, context) => {
          const parent = await ctx.session.get({ sessionID: context.sessionID });
          // Child sessions hide composer pills, so ACP tasks must be owned by a top-level session.
          if (parent.parentID !== undefined) {
            throw new Error(
              "Nested ACP delegation from a subagent session is not supported. Delegate from the main session.",
            );
          }

          const started = await deps.tasks.startOrContinue(ctx, deps.getConfig(), deps.interactions, {
            parentSessionID: context.sessionID,
            cwd: parent.location.directory,
            ...(input.agent === undefined ? {} : { agentID: input.agent }),
            ...(input.description === undefined ? {} : { description: input.description }),
            prompt: input.prompt,
            ...(input.taskID === undefined ? {} : { taskID: input.taskID }),
            ...(input.model === undefined ? {} : { model: input.model }),
            ...(input.thought === undefined ? {} : { thought: input.thought }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
          });

          const actionNote = started.steered
            ? `Steered running ACP task ${started.task.id} (${started.task.agentName}) with updated instructions.`
            : started.continued
              ? `Sent follow-up to ACP task ${started.task.id} (${started.task.agentName}).`
              : `ACP task ${started.task.id} (${started.task.agentName}) is running in the background.`;

          const output = [
            actionNote,
            `You will receive a <background-result kind="acp_task" taskID="${started.task.id}"> message when it finishes.`,
            "DO NOT sleep, poll, or duplicate this task's work.",
            "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
            `To send follow-ups or steer it while it runs, call acp_delegate again with taskID="${started.task.id}".`,
          ].join("\n");

          return {
            content: output,
            metadata: {
              taskID: started.task.id,
              agent: started.task.agentID,
              status: started.task.status,
            },
          };
        },
      });
    }),

    ctx.tool.hook("execute.before", async (event) => {
      if (event.input === null || typeof event.input !== "object") return;

      // Strip empty optional string fields on `acp_delegate` (matches OpenCode's native `subagent` hook).
      if (event.tool === "acp_delegate") {
        const record = { ...(event.input as Record<string, unknown>) };
        let changed = false;
        for (const key of ["agent", "description", "taskID", "model", "thought", "mode"] as const) {
          if (record[key] === "") {
            delete record[key];
            changed = true;
          }
        }
        if (changed) event.input = record;
        return;
      }

      // Block OpenCode's native `subagent` tool from selecting any ACP provider.
      if (event.tool !== "subagent") return;
      const input = event.input as { agent?: unknown; model?: unknown };

      let providerID: string | undefined;
      if (typeof input.model === "string" && input.model.includes("/")) {
        providerID = input.model.slice(0, input.model.indexOf("/"));
      }

      if (providerID === undefined && typeof input.agent === "string" && input.agent.length > 0) {
        try {
          const { data: agents } = await ctx.agent.list();
          const target = agents.find((a) => a.id === input.agent || a.name === input.agent);
          providerID = target?.model?.providerID;
        } catch {
          // Best-effort lookup; provider.ts and provider-guard.ts still enforce hard rejection.
        }
      }

      if (providerID === undefined) {
        try {
          const parent = await ctx.session.get({ sessionID: event.sessionID });
          providerID = parent.model?.providerID;
        } catch {
          return;
        }
      }

      if (providerID !== undefined && isAcpProviderID(providerID)) {
        throw new Error(
          `Native OpenCode subagent cannot use ACP provider "${providerID}". Use \`acp_delegate\` (and \`acp_agents\` to list available ACP agents) to run background ACP tasks instead.`,
        );
      }
    }),

    ctx.session.hook("context", (event) => {
      const delegate = event.tools["acp_delegate"];
      if (delegate === undefined) return;

      const ready = deps
        .getConfig()
        .agents.filter((agent) => deps.agents.availability(agent).phase === "running")
        .map((agent) => {
          const entry = deps.agents.get(agent.id);
          const count = entry?.catalog?.models.length ?? 0;
          return `- ${agent.id} (${agent.name}, ${count} models)`;
        });

      if (ready.length === 0) return;
      delegate.description = [
        delegate.description,
        "",
        "Available ACP agents on this server (call `acp_agents` for full model/mode details):",
        ...ready,
      ].join("\n");
    }),
  ]);

  return registrations;
}
