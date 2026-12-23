import type { Plugin } from "@opencode/plugin";

import { buildPrompt, normalizeSuggestion, truncate } from "./prompt";
import { SuggestNextInputSchema, type SuggestNextInput } from "./rpc";

type Messages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

const pendingPredictions = new Map<string, number>();

interface SuggestionCacheEntry {
  assistantMessageID: string;
  result?: { suggestion: string | null };
  pending?: Promise<string | null>;
}

const suggestionCache = new Map<string, SuggestionCacheEntry>();

function cacheEntry(sessionID: string, assistantMessageID: string): SuggestionCacheEntry {
  const existing = suggestionCache.get(sessionID);
  if (existing?.assistantMessageID === assistantMessageID) return existing;
  const entry: SuggestionCacheEntry = { assistantMessageID };
  suggestionCache.set(sessionID, entry);
  return entry;
}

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

async function generateSuggestion(
  ctx: Plugin.Context,
  sessionID: string,
  prompt: string,
  commands: readonly { name: string }[],
  signal: AbortSignal,
): Promise<string | null> {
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

  let lastAssistant: Extract<(typeof messages)[number], { type: "assistant" }> | undefined;
  for (let i = idleIndex - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.type === "assistant") {
      lastAssistant = message;
      break;
    }
  }
  if (!lastAssistant) return null;

  const cached = cacheEntry(sessionID, lastAssistant.id);
  if (cached.result) return cached.result.suggestion;
  if (cached.pending) return cached.pending;

  const transcript = recentTranscript(messages);
  if (!transcript) return null;

  const commands = await eligibleCommands(ctx);
  const entry = cacheEntry(sessionID, lastAssistant.id);
  if (entry.result) return entry.result.suggestion;
  if (entry.pending) return entry.pending;

  const prompt = buildPrompt(transcript, commands);
  const pending = generateSuggestion(ctx, sessionID, prompt, commands, signal);
  entry.pending = pending;
  try {
    const suggestion = await pending;
    entry.result = { suggestion };
    return suggestion;
  } finally {
    if (entry.pending === pending) entry.pending = undefined;
  }
}
