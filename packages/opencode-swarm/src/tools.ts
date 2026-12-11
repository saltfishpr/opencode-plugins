import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";
import type { SwarmRuntime } from "./runtime.js";

const ModelSpecSchema = z.union([
  z.string().min(1),
  z.object({
    providerID: z.string().min(1),
    id: z.string().min(1),
    variant: z.string().min(1).optional(),
  }),
]);

const SwarmToolInputSchema = z.object({
  action: z
    .enum(["title", "add", "status", "models", "agents", "model", "interrupt", "kill", "resume"])
    .describe(
      "Swarm management action: status, models, agents, add (spawn member), model (switch model), interrupt, kill, title or resume (monitor).",
    ),
  title: z.string().optional().describe("Short swarm title, for action 'title'."),
  name: z
    .string()
    .optional()
    .describe(
      "Worker roster name (lowercase a-z/0-9, up to 24 chars of a-z, 0-9, -, _; not all/coordinator/coordinator-*), for add, model, interrupt, or kill.",
    ),
  brief: z.string().optional().describe("Worker's public assignment posted on the board, for action 'add'."),
  role: z
    .enum(["worker", "verifier", "monitor", "narrator"])
    .optional()
    .describe("Protocol role for add (default worker). Independent of roster name."),
  model: ModelSpecSchema.optional().describe(
    'Optional model override as "providerID/modelID" (or "providerID/modelID:variant") or { providerID, id, variant? }, for add or model.',
  ),
  agent: z.string().optional().describe("Optional agent ID override, for action 'add'."),
  workspace: z
    .enum(["inherit", "worktree"])
    .optional()
    .describe(
      'Worker workspace mode for action "add": "inherit" (default, shared directory) or "worktree" (isolated git worktree).',
    ),
});

const PostMessageInputSchema = z.object({
  text: z
    .string()
    .min(1)
    .describe("Message to post to the shared swarm board. Mention @<name>, @coordinator, or @all to wake recipients."),
});

const ReadBoardInputSchema = z.object({
  status: z.boolean().optional().describe("Include member diagnostics and pending handoffs."),
  since: z.number().int().min(0).optional().describe("Return the oldest messages posted after this sequence number."),
  seqs: z
    .array(z.number().int().min(1))
    .optional()
    .describe("Return exactly these sequence numbers, ignoring since and limit."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum number of messages to return (default 20)."),
});

const SwarmWaitInputSchema = z.object({
  since: z
    .number()
    .int()
    .min(0)
    .describe("Wait after this board sequence. Use readThroughSeq to avoid skipping unread messages."),
  mentions_only: z
    .boolean()
    .optional()
    .describe("Wake only when mentioned by @name or @all (default true). Pass false to wake on any message."),
});

function jsonResult(value: unknown) {
  return { content: JSON.stringify(value, null, 2) };
}

export async function registerSwarmToolsAndCommands(
  ctx: Plugin.Context,
  runtime: SwarmRuntime,
): Promise<Registration[]> {
  const registrations: Registration[] = [];

  registrations.push(
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "swarm",
        description:
          "Manage the active swarm: inspect status/models/agents, spawn workers (add), switch a member's model, interrupt or kill workers, or set the swarm title.",
        input: SwarmToolInputSchema,
        execute: async (input, toolCtx) => {
          switch (input.action) {
            case "resume":
              return jsonResult(await runtime.resumeMonitor(ctx, toolCtx.sessionID));
            case "title": {
              if (!input.title) {
                throw new Error('Action "title" requires `title`.');
              }
              return jsonResult(await runtime.setTitle(ctx, toolCtx.sessionID, input.title));
            }
            case "status": {
              return jsonResult(runtime.getStatus(toolCtx.sessionID));
            }
            case "models": {
              return jsonResult({ models: await runtime.listModels(ctx) });
            }
            case "agents": {
              return jsonResult({ agents: await runtime.listAgents(ctx) });
            }
            case "add": {
              if (!input.name || !input.brief) {
                throw new Error('Action "add" requires both `name` and `brief`.');
              }
              return jsonResult(
                await runtime.addWorker(ctx, toolCtx.sessionID, {
                  name: input.name,
                  brief: input.brief,
                  role: input.role,
                  ...(input.model !== undefined ? { model: input.model } : {}),
                  ...(input.agent !== undefined ? { agent: input.agent } : {}),
                  ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
                }),
              );
            }
            case "model": {
              if (input.model === undefined) {
                throw new Error('Action "model" requires `model`.');
              }
              return jsonResult(await runtime.switchModel(ctx, toolCtx.sessionID, input.name, input.model));
            }
            case "interrupt": {
              if (!input.name) {
                throw new Error('Action "interrupt" requires `name`.');
              }
              return jsonResult(await runtime.interruptWorker(ctx, toolCtx.sessionID, input.name));
            }
            case "kill": {
              if (!input.name) {
                throw new Error('Action "kill" requires `name`.');
              }
              return jsonResult(await runtime.killWorker(ctx, toolCtx.sessionID, input.name));
            }
          }
        },
      });

      editor.add({
        name: "post_message",
        description:
          "Post a message to the shared swarm message board. Mention @<name>, @coordinator, or @all to wake recipients.",
        input: PostMessageInputSchema,
        execute: async (input, toolCtx) => {
          return jsonResult(await runtime.postMessage(ctx, toolCtx.sessionID, input.text));
        },
      });

      editor.add({
        name: "read_board",
        description:
          "Read messages from the shared swarm message board (oldest first when using `since`, or most recent otherwise).",
        input: ReadBoardInputSchema,
        execute: async (input, toolCtx) => {
          return jsonResult(
            await runtime.readBoard(ctx, toolCtx.sessionID, {
              ...(input.since !== undefined ? { since: input.since } : {}),
              status: input.status,
              ...(input.seqs !== undefined ? { seqs: input.seqs } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }),
          );
        },
      });

      editor.add({
        name: "swarm_wait",
        description:
          "Non-blocking wait: returns immediately with any unread matching messages after `since`, or parks you so you can end your turn and be woken automatically at 0 idle tokens.",
        input: SwarmWaitInputSchema,
        execute: async (input, toolCtx) => {
          return jsonResult(
            await runtime.waitBoard(ctx, toolCtx.sessionID, {
              since: input.since,
              ...(input.mentions_only !== undefined ? { mentionsOnly: input.mentions_only } : {}),
            }),
          );
        },
      });
    }),
  );

  registrations.push(
    await ctx.command.transform((editor) => {
      editor.add({
        name: "swarm",
        description: "Activate Swarm coordinator mode on the current session (optional task prompt).",
        execute: async ({ sessionID, prompt, delivery }) => {
          await runtime.activateSwarm(ctx, sessionID, prompt.text, delivery);
        },
      });
    }),
  );

  return registrations;
}
