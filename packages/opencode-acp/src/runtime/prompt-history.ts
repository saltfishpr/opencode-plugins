export function hasAssistantHistory(prompt: readonly { role: string; content: unknown }[]): boolean {
  return prompt.some((message) => message.role === "assistant" && contentParts(message).length > 0);
}

export function firstUserText(messages: readonly { role: string; content: unknown }[]): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = contentParts(message)
      .filter((part): part is { type: "text"; text: string } => {
        const value = part as { type?: unknown; text?: unknown };
        return value.type === "text" && typeof value.text === "string";
      })
      .map((part) => part.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length > 0) return text.length > 60 ? `${text.slice(0, 57)}...` : text;
  }
  return undefined;
}

function contentParts(message: { content: unknown }): readonly unknown[] {
  return Array.isArray(message.content) ? message.content : [];
}

/** Text from user messages admitted after the last assistant reply, for steer/queue. */
export function earlierUserText(
  prompt: readonly { role: string; content: unknown }[],
  skip: number,
): string | undefined {
  let lastUser = -1;
  for (let index = prompt.length - 1; index >= 0; index--) {
    if (prompt[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  if (lastUser < 0) return undefined;

  let start = 0;
  for (let index = lastUser - 1; index >= 0; index--) {
    if (prompt[index]?.role === "assistant") {
      start = index + 1;
      break;
    }
  }

  const lines: string[] = [];
  let userIndex = prompt.slice(0, start).filter((message) => message.role === "user").length;
  for (const message of prompt.slice(start, lastUser)) {
    if (message.role !== "user") continue;
    if (userIndex >= skip) {
      for (const part of contentParts(message)) {
        const value = part as { type?: unknown; text?: unknown };
        if (value.type === "text" && typeof value.text === "string" && value.text.trim().length > 0) {
          lines.push(value.text.trim());
        }
      }
    }
    userIndex++;
  }
  return lines.length > 0 ? lines.join("\n\n") : undefined;
}

export function promptUserCount(prompt: readonly { role: string }[]): number {
  return prompt.reduce((count, message) => (message.role === "user" ? count + 1 : count), 0);
}
