const PROMPT_EXCERPT_LENGTH = 240;
const REPLY_EXCERPT_LENGTH = 200;

export interface RailTurn {
  readonly id: string;
  readonly messageId: string;
  readonly index: number;
  readonly prompt: string;
  reply?: string;
  readonly timestamp: number;
  steps: number;
  completed: boolean;
}

export interface RailTurns {
  turns: RailTurn[];
  indexByMessage: Map<string, number>;
}

function excerpt(text: string, maxLength: number, fromTail = false): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  if (fromTail) {
    return `…${normalized.slice(-maxLength).trimStart()}`;
  }
  return `${normalized.slice(0, maxLength).trimEnd()}…`;
}

/**
 * Pairs each user prompt in `Timeline.Turns()` with any following assistant reply
 * summaries so clicking jumps to the prompt while reading either prompt or reply
 * highlights the same turn in the rail.
 */
export function buildRailTurns(summaries: readonly TurnSummary[], emptyPromptLabel: string): RailTurns {
  const turns: RailTurn[] = [];
  const indexByMessage = new Map<string, number>();

  for (const item of summaries) {
    if (item.role === "user") {
      turns.push({
        id: item.id,
        messageId: item.messageId,
        index: turns.length + 1,
        prompt: excerpt(item.text, PROMPT_EXCERPT_LENGTH) || emptyPromptLabel,
        timestamp: item.timestamp,
        steps: 0,
        completed: item.completed,
      });
    } else {
      const current = turns[turns.length - 1];
      if (!current) continue;
      current.steps += item.steps;
      current.completed = item.completed;
      if (item.text.trim() !== "") {
        current.reply = excerpt(item.text, REPLY_EXCERPT_LENGTH, true);
      }
    }

    indexByMessage.set(item.messageId, turns.length - 1);
  }

  return { turns, indexByMessage };
}
