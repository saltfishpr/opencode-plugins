import type { Plugin } from "@opencode/plugin";

import { buildPrompt, normalizeSuggestion, truncate } from "./prompt";
import { SuggestNextInputSchema, type SuggestNextInput } from "./rpc";

type Messages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

const pendingPredictions = new Map<string, number>();

export function isPredictionRequest(sessionID: string): boolean {
  return (pendingPredictions.get(sessionID) ?? 0) > 0;
}

function recentTranscript(messages: Messages): string {
  const lines: string[] = [];
  for (let i = messages.length - 1; i >= 0 && lines.length < 6; i--) {
    const message = messages[i];
    if (message.type !== "user" && message.type !== "assistant") continue;
    const text =
      message.type === "user"
        ? message.text
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
    const excerpt = truncate(text.trim().replace(/\s+/gu, " "), 600);
    if (excerpt) lines.push(`${message.type}: ${excerpt}`);
  }
  return lines.reverse().join("\n");
}

async function eligibleCommands(ctx: Plugin.Context) {
  try {
    const [commands, skills] = await Promise.all([ctx.command.list(), ctx.skill.list()]);
    const descriptions = new Map(skills.data.map((skill) => [skill.id, skill.description]));
    return commands.data
      .filter((command) => descriptions.has(command.name))
      .map((command) => {
        const description = command.description || descriptions.get(command.name) || "";
        return { name: command.name, description: truncate(description.trim().replace(/\s+/gu, " "), 120) };
      });
  } catch {
    return [];
  }
}

export async function suggestNext(ctx: Plugin.Context, input: SuggestNextInput, signal: AbortSignal) {
  const { sessionID } = SuggestNextInputSchema.parse(input);
  const messages = await ctx.session.context({ sessionID }, { signal });
  let idleIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === "idle") {
      idleIndex = i;
      break;
    }
  }
  const lastIdle = idleIndex >= 0 ? messages[idleIndex] : undefined;
  if (lastIdle?.type !== "idle" || lastIdle.outcome !== "succeeded") return null;

  const hasAssistant = messages.slice(0, idleIndex).some((message) => message.type === "assistant");
  if (!hasAssistant) return null;

  const transcript = recentTranscript(messages);
  if (!transcript) return null;

  const commands = await eligibleCommands(ctx);
  const prompt = buildPrompt(transcript, commands);
  pendingPredictions.set(sessionID, (pendingPredictions.get(sessionID) ?? 0) + 1);
  try {
    const { text } = await ctx.session.generate({ sessionID, prompt }, { signal });
    return normalizeSuggestion(
      text,
      commands.map((command) => command.name),
    );
  } finally {
    const remaining = (pendingPredictions.get(sessionID) ?? 1) - 1;
    if (remaining > 0) pendingPredictions.set(sessionID, remaining);
    else pendingPredictions.delete(sessionID);
  }
}
