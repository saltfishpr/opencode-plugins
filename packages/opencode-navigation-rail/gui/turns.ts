const PROMPT_EXCERPT_LENGTH = 240;
const REPLY_EXCERPT_LENGTH = 200;

export interface RailTurn {
  readonly id: string;
  readonly messageId: string;
  readonly index: number;
  readonly prompt: string;
  readonly reply?: string;
}

export interface RailTurns {
  readonly turns: readonly RailTurn[];
  readonly indexByMessage: ReadonlyMap<string, number>;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function truncateWithEllipsis(text: string, maxLength: number, fromTail: boolean): string {
  if (text.length <= maxLength) return text;
  if (!fromTail) {
    let end = maxLength;
    if (isHighSurrogate(text.charCodeAt(end - 1))) end--;
    return `${text.slice(0, end).trimEnd()}…`;
  }
  let start = text.length - maxLength;
  if (isLowSurrogate(text.charCodeAt(start))) start++;
  return `…${text.slice(start).trimStart()}`;
}

function excerpt(text: string, maxLength: number, fromTail = false): string {
  return truncateWithEllipsis(text.replace(/\s+/gu, " ").trim(), maxLength, fromTail);
}

/**
 * Pairs each user prompt in `Timeline.Turns()` with any following assistant reply
 * summaries. Only the latest non-empty reply of a turn is kept.
 */
export function buildRailTurns(summaries: readonly TurnSummary[], emptyPromptLabel: string): RailTurns {
  type MutableRailTurn = Omit<RailTurn, "reply"> & { reply?: string };

  const turns: MutableRailTurn[] = [];
  const indexByMessage = new Map<string, number>();

  for (const item of summaries) {
    if (item.role === "user") {
      turns.push({
        id: item.id,
        messageId: item.messageId,
        index: turns.length + 1,
        prompt: excerpt(item.text, PROMPT_EXCERPT_LENGTH) || emptyPromptLabel,
      });
    } else {
      const current = turns[turns.length - 1];
      if (current === undefined) continue;
      const reply = excerpt(item.text, REPLY_EXCERPT_LENGTH, true);
      if (reply !== "") current.reply = reply;
    }

    if (item.messageId !== "") {
      indexByMessage.set(item.messageId, turns.length - 1);
    }
  }

  return { turns, indexByMessage };
}
