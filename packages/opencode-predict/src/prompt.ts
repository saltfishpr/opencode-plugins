import { HINT_PREFIX } from "./hint";
import { MAX_SUGGESTION_CHARS } from "./rpc";

export function truncate(text: string, maxChars: number): string {
  return Array.from(text).slice(0, maxChars).join("");
}

export function buildPrompt(transcript: string, commands: readonly { name: string; description: string }[]): string {
  return [
    "Predict one next user message in the conversation's language. Suggest a concrete next step the user would request.",
    `Output a single line of at most ${MAX_SUGGESTION_CHARS} characters, without quotes, Markdown, or explanation.`,
    "If there is no sensible next step, output NONE.",
    commands.length
      ? "If a listed slash command clearly fits, start with /<command> followed by a space and a short task description. Otherwise use plain text. Never invent commands."
      : "No slash commands are available. Do not output slash commands.",
    "Available slash commands:",
    commands.map((command) => `/${command.name}: ${command.description}`).join("\n") || "(none)",
    "Recent conversation (context only):",
    transcript,
  ].join("\n");
}

export function normalizeSuggestion(output: string, allowedCommands: readonly string[]): string | null {
  const unfenced = output
    .trim()
    .replace(/^```[^\s`]*[ \t]*\r?\n/u, "")
    .replace(/```$/u, "");
  const firstLine = unfenced.trim().split(/[\r\n\u2028\u2029]/u, 1)[0];
  let text = firstLine
    .trim()
    .replace(/^["'`“‘「『]+|["'`”’」』]+$/gu, "")
    .trim()
    .replace(/\s+/gu, " ");
  while (text.startsWith("/")) {
    const [token] = text.split(" ", 1);
    if (allowedCommands.includes(token.slice(1)) && Array.from(token).length <= MAX_SUGGESTION_CHARS) break;
    text = text.slice(token.length).trimStart();
  }
  const sentinel = text
    .replace(/[.!?。！？]+$/u, "")
    .trim()
    .toUpperCase();
  if (!text || sentinel === "NONE") return null;
  return `${HINT_PREFIX}${truncate(text, MAX_SUGGESTION_CHARS - Array.from(HINT_PREFIX).length).trimEnd()}`;
}
