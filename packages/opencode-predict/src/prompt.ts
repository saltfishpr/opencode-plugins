import { HINT_PREFIX } from "./hint";
import { MAX_SUGGESTION_CHARS } from "./rpc";

export function truncate(text: string, maxChars: number): string {
  return Array.from(text).slice(0, maxChars).join("");
}

export function buildPrompt(commands: readonly { name: string; description: string }[]): string {
  return [
    "Predict the user's literal next message in this conversation, in the conversation's language and the user's own voice.",
    `Output one line of plain text only, at most ${MAX_SUGGESTION_CHARS} characters. Do not explain or answer the conversation. Do not use Markdown, quotes, tools, or actions.`,
    "If there is no sensible next message, output NONE.",
    commands.length
      ? "If a listed slash command clearly fits, start with /<command> followed by a space and the user's task text. Otherwise use plain text. Only use slash commands from the list; never invent one."
      : "No slash commands are available. Do not output slash commands.",
    "Available slash commands:",
    commands.map((command) => `/${command.name}: ${command.description}`).join("\n") || "(none)",
  ].join("\n");
}

export function normalizeSuggestion(output: string, allowedCommands: readonly string[]): string | null {
  const unfenced = output
    .trim()
    .replace(/^```[^\s`]*[ \t]*\r?\n/u, "")
    .replace(/```$/u, "");
  const firstLine = unfenced.trim().split(/[\r\n\u2028\u2029]/u, 1)[0];
  const text = firstLine
    .trim()
    .replace(/^["'`“‘「『]+|["'`”’」』]+$/gu, "")
    .trim()
    .replace(/\s+/gu, " ");
  if (text.startsWith("/")) {
    const [token] = text.split(" ", 1);
    if (!allowedCommands.includes(token.slice(1)) || Array.from(token).length > MAX_SUGGESTION_CHARS) return null;
  }
  const sentinel = text
    .replace(/[.!?。！？]+$/u, "")
    .trim()
    .toUpperCase();
  if (!text || sentinel === "NONE") return null;
  return `${HINT_PREFIX}${truncate(text, MAX_SUGGESTION_CHARS).trimEnd()}`;
}
