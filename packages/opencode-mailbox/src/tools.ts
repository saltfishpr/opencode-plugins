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
    .enum(["directory", "send", "inbox", "read", "ack", "status", "nudge", "close"])
    .describe("Mailbox operation to perform."),
  to: z.string().optional().describe("Recipient mailbox address, or `parent` for your parent agent."),
  key: z.string().optional().describe("Caller-chosen idempotency key, 1-64 printable ASCII characters."),
  body: z.string().optional().describe("Message body, at most 8 KiB UTF-8."),
  kind: z.enum(["finding", "dependency", "question", "handoff"]).optional().describe("Message kind."),
  priority: z.enum(["normal", "high"]).optional().describe("Message priority filter."),
  ack_required: z.boolean().optional().describe("Ask the recipient to acknowledge the message."),
  reply_to: z.string().optional().describe("Message id you received and are replying to."),
  after_seq: z.number().optional().describe("For inbox: only return messages after this sequence."),
  limit: z.number().optional().describe("For inbox: maximum envelopes to return, 1-50."),
  id: z.string().optional().describe("Message id for read, ack, status, or nudge."),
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
          "Send and receive messages through opencode-mailbox. Use `directory` to discover your own address and coworkers. Message bodies are available only through `read`. No action starts a new model turn.",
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
          "Use when the mailbox tool or a mailbox address is available to coordinate with coworker agents: discover contacts, send findings or questions, check inbox, read and acknowledge messages.",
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
