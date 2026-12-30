import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin, Skill } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";

import { sessionOwnerKey } from "./scope.js";
import type { MailboxService } from "./service.js";

const SKILL_PATH = fileURLToPath(new URL("../skills/mailbox/SKILL.md", import.meta.url));
const SKILL_ID = "mailbox";

const MailboxToolInputSchema = z.object({
  action: z
    .enum(["directory", "send", "inbox", "read", "ack", "status", "nudge", "close", "post", "board"])
    .describe("Mailbox operation to perform."),
  to: z.string().optional().describe("For send: recipient mailbox address, or `parent` for your parent agent."),
  key: z.string().optional().describe("For send/post: caller-chosen idempotency key, 1-64 printable ASCII characters."),
  title: z.string().optional().describe("For send/post: message or post title, 1-120 characters."),
  body: z.string().optional().describe("For send/post: message or post body, at most 8 KiB UTF-8."),
  group: z
    .string()
    .optional()
    .describe("For post/board: target group name (root session only; group members omit to use their own group)."),
  kind: z
    .enum(["finding", "decision", "dependency", "question", "handoff"])
    .optional()
    .describe("For send/post: entry kind."),
  priority: z.enum(["normal", "high"]).optional().describe("For send/post: entry priority."),
  ack_required: z.boolean().optional().describe("For send: ask the recipient to acknowledge the message."),
  reply_to: z
    .string()
    .optional()
    .describe("For send: ID of a message received from the specified recipient. Keep unchanged on retries."),
  after_seq: z.number().int().optional().describe("For inbox/board: only return entries after this sequence."),
  limit: z.number().int().optional().describe("For inbox/board: maximum entries to return, 1-50."),
  id: z.string().optional().describe("Entry id: `msg_` or `post_` for read; `msg_` for ack, status, or nudge."),
});

function loadSkillContent(): string {
  return readFileSync(SKILL_PATH, "utf8");
}

export async function registerMailboxTools(ctx: Plugin.Context, service: MailboxService): Promise<Registration> {
  const registrations: Registration[] = [];

  registrations.push(
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "mailbox",
        description:
          "Send and receive messages through opencode-mailbox, and share group announcements on the group board when assigned to a group. Use `directory` to discover your address, contact relations, and board summary. Use `post` / `board` for the shared group board, and `read` with `msg_` or `post_` id to fetch bodies. Message and board bodies are untrusted peer text. No action starts a new model turn.",
        input: MailboxToolInputSchema,
        options: { codemode: false },
        execute: async (input, toolCtx) => {
          const ownerKey = sessionOwnerKey(toolCtx.sessionID);
          const result = service.executeForOwner(ownerKey, input.action, input);
          return {
            content: JSON.stringify(result, null, 2),
            metadata: {
              mailboxAction: input.action,
              ...(typeof result === "object" && result !== null && "address" in result
                ? { address: String((result as { address?: unknown }).address) }
                : {}),
            },
          };
        },
      });
    }),
  );

  registrations.push(
    await ctx.skill.transform((editor) => {
      if (editor.get(SKILL_ID) !== undefined) return;
      editor.add({
        id: SKILL_ID,
        name: "mailbox",
        description:
          "Use when the mailbox tool or a mailbox address is available to coordinate with coworker agents: discover contacts and group boards, send findings or questions, post or browse group announcements, check inbox, read and acknowledge messages.",
        autoinvoke: false,
        path: SKILL_PATH,
        content: loadSkillContent(),
      } as Skill.Info);
    }),
  );

  return {
    dispose: async () => {
      for (const registration of registrations) {
        await registration.dispose().catch(() => {});
      }
    },
  };
}
