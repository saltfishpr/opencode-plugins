const PROMPT_EXCERPT_LENGTH = 240;
const REPLY_EXCERPT_LENGTH = 200;
// Keep only enough normalized tail text for the final excerpt while pages stream in.
const REPLY_TAIL_BUFFER = 512;

export interface RailTurn {
  readonly id: string;
  readonly messageId: string;
  readonly replyMessageId?: string;
  readonly index: number;
  readonly prompt: string;
  readonly reply?: string;
}

export interface RailTurns {
  readonly turns: readonly RailTurn[];
  readonly indexByMessage: ReadonlyMap<string, number>;
}

export interface RailTurnMessagesBuilder {
  add(message: unknown): void;
  build(): RailTurns;
}

interface MutableRailTurn {
  readonly id: string;
  readonly messageId: string;
  replyMessageId?: string;
  readonly index: number;
  readonly prompt: string;
  reply?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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
      if (current.replyMessageId === undefined && item.messageId !== "") {
        current.replyMessageId = item.messageId;
      }
      const reply = excerpt(item.text, REPLY_EXCERPT_LENGTH, true);
      if (reply !== "") current.reply = reply;
    }

    if (item.messageId !== "") {
      indexByMessage.set(item.messageId, turns.length - 1);
    }
  }

  return { turns, indexByMessage };
}

/**
 * Streams server message pages into rail turns without retaining raw message bodies.
 * Matches the host's user-prompt grouping and the first assistant message anchor.
 */
export function createRailTurnMessagesBuilder(emptyPromptLabel: string): RailTurnMessagesBuilder {
  const turns: MutableRailTurn[] = [];
  const indexByMessage = new Map<string, number>();
  let current: MutableRailTurn | undefined;
  let replyTail = "";

  function add(message: unknown): void {
    if (!isRecord(message)) return;
    const id = typeof message.id === "string" ? message.id : "";
    if (id === "") return;

    if (message.type === "user") {
      const text = typeof message.text === "string" ? message.text : "";
      current = {
        id,
        messageId: id,
        index: turns.length + 1,
        prompt: excerpt(text, PROMPT_EXCERPT_LENGTH) || emptyPromptLabel,
      };
      turns.push(current);
      indexByMessage.set(id, turns.length - 1);
      replyTail = "";
      return;
    }

    if (message.type !== "assistant" || current === undefined) return;
    if (current.replyMessageId === undefined) {
      current.replyMessageId = id;
      indexByMessage.set(id, turns.length - 1);
    }

    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
      const text = part.text.replace(/\s+/gu, " ").trim();
      if (text === "") continue;
      replyTail = replyTail === "" ? text : `${replyTail} ${text}`;
      if (replyTail.length > REPLY_TAIL_BUFFER) {
        replyTail = replyTail.slice(-REPLY_TAIL_BUFFER);
      }
      current.reply = excerpt(replyTail, REPLY_EXCERPT_LENGTH, true);
    }
  }

  return {
    add,
    build: () => ({ turns, indexByMessage }),
  };
}

/**
 * Overlays the live loaded-window turns onto the full server history so streaming
 * replies and newly created turns update without refetching all history pages.
 */
export function mergeRailTurns(base: RailTurns, live: RailTurns): RailTurns {
  if (live.turns.length === 0) return base;

  const turns = base.turns.slice();
  const indexByMessage = new Map<string, number>();
  const indexByUserMessage = new Map<string, number>();
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index];
    if (turn === undefined) continue;
    indexByUserMessage.set(turn.messageId, index);
    indexByMessage.set(turn.messageId, index);
    if (turn.replyMessageId !== undefined) indexByMessage.set(turn.replyMessageId, index);
  }

  for (const liveTurn of live.turns) {
    const existing = indexByUserMessage.get(liveTurn.messageId);
    if (existing !== undefined) {
      const baseTurn = turns[existing];
      if (baseTurn === undefined) continue;
      const merged: RailTurn = {
        ...liveTurn,
        index: baseTurn.index,
        ...((liveTurn.replyMessageId ?? baseTurn.replyMessageId)
          ? { replyMessageId: liveTurn.replyMessageId ?? baseTurn.replyMessageId }
          : {}),
      };
      turns[existing] = merged;
      indexByMessage.set(merged.messageId, existing);
      if (merged.replyMessageId !== undefined) indexByMessage.set(merged.replyMessageId, existing);
      continue;
    }

    const nextIndex = turns.length;
    const merged: RailTurn = { ...liveTurn, index: nextIndex + 1 };
    turns.push(merged);
    indexByUserMessage.set(merged.messageId, nextIndex);
    indexByMessage.set(merged.messageId, nextIndex);
    if (merged.replyMessageId !== undefined) indexByMessage.set(merged.replyMessageId, nextIndex);
  }

  return { turns, indexByMessage };
}
