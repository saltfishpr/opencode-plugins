import type { SessionMessageAssistant } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";

import { buildPrompt, normalizeSuggestion, truncate } from "./prompt";
import { SuggestNextInputSchema, type SuggestNextInput } from "./rpc";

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
  const { text } = await ctx.session.generate({ sessionID, prompt }, { signal });
  return normalizeSuggestion(
    text,
    commands.map((command) => command.name),
  );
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

  let lastAssistant: SessionMessageAssistant | undefined;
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

  const commands = await eligibleCommands(ctx);
  const entry = cacheEntry(sessionID, lastAssistant.id);
  if (entry.result) return entry.result.suggestion;
  if (entry.pending) return entry.pending;

  const prompt = buildPrompt(commands);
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
