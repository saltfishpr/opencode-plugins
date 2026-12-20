const PROMPT_EXCERPT_LENGTH = 240;
const REPLY_EXCERPT_LENGTH = 200;
// Keep only enough normalized tail text for the final excerpt while pages stream in.
const REPLY_TAIL_BUFFER = 512;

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

export interface RailTurnMessagesBuilder {
  add(message: unknown): void;
  build(): RailTurns;
}

export interface HistoryPage {
  readonly items: readonly unknown[];
  readonly nextCursor?: string;
}

interface MutableRailTurn {
  readonly id: string;
  readonly messageId: string;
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

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function excerpt(text: string, maxLength: number, fromTail = false): string {
  return truncateWithEllipsis(normalizeWhitespace(text), maxLength, fromTail);
}

/**
 * Validates a paginated `/api/session/:id/message` JSON response envelope.
 */
export function parseHistoryPage(json: unknown): HistoryPage | null {
  if (!isRecord(json) || !Array.isArray(json.data)) return null;
  const cursor = isRecord(json.cursor) ? json.cursor.next : undefined;
  const nextCursor = typeof cursor === "string" && cursor !== "" ? cursor : undefined;
  return nextCursor !== undefined ? { items: json.data, nextCursor } : { items: json.data };
}

/**
 * Pairs each user prompt in `Timeline.Turns()` with any following assistant reply
 * summaries. Empty prompts remain `""`; only the latest non-empty reply of a turn is kept.
 */
export function buildRailTurns(summaries: readonly TurnSummary[]): RailTurns {
  const turns: MutableRailTurn[] = [];
  const indexByMessage = new Map<string, number>();

  for (const item of summaries) {
    if (item.role === "user") {
      turns.push({
        id: item.id,
        messageId: item.messageId,
        index: turns.length + 1,
        prompt: excerpt(item.text, PROMPT_EXCERPT_LENGTH),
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

/**
 * Streams server message pages into rail turns without retaining raw message bodies.
 * Maps every assistant message id to its owning user turn; empty prompts remain `""`.
 */
export function createRailTurnMessagesBuilder(): RailTurnMessagesBuilder {
  const turns: MutableRailTurn[] = [];
  const indexByMessage = new Map<string, number>();
  let current: MutableRailTurn | undefined;
  let replyTail = "";

  function flushReply(): void {
    if (current !== undefined && replyTail !== "") {
      current.reply = truncateWithEllipsis(replyTail, REPLY_EXCERPT_LENGTH, true);
    }
  }

  function add(message: unknown): void {
    if (!isRecord(message)) return;
    const id = typeof message.id === "string" ? message.id : "";
    if (id === "") return;

    if (message.type === "user") {
      flushReply();
      const text = typeof message.text === "string" ? message.text : "";
      current = {
        id,
        messageId: id,
        index: turns.length + 1,
        prompt: excerpt(text, PROMPT_EXCERPT_LENGTH),
      };
      turns.push(current);
      indexByMessage.set(id, turns.length - 1);
      replyTail = "";
      return;
    }

    if (message.type !== "assistant" || current === undefined) return;
    indexByMessage.set(id, turns.length - 1);

    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
      const text = normalizeWhitespace(part.text);
      if (text === "") continue;
      replyTail = replyTail === "" ? text : `${replyTail} ${text}`;
      if (replyTail.length > REPLY_TAIL_BUFFER) {
        let start = replyTail.length - REPLY_TAIL_BUFFER;
        if (isLowSurrogate(replyTail.charCodeAt(start))) start++;
        replyTail = replyTail.slice(start);
      }
    }
  }

  return {
    add,
    build() {
      flushReply();
      return { turns, indexByMessage };
    },
  };
}

/**
 * Overlays the live loaded-window turns onto the full server history so streaming
 * replies and newly created turns update without refetching all history pages.
 * Preserves all message-id mappings from both `base` and `live`.
 */
export function mergeRailTurns(base: RailTurns, live: RailTurns): RailTurns {
  if (live.turns.length === 0) return base;

  const turns = base.turns.slice();
  const indexByMessage = new Map<string, number>(base.indexByMessage);
  const indexByUserMessage = new Map<string, number>();
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index];
    if (turn === undefined) continue;
    indexByUserMessage.set(turn.messageId, index);
  }

  const liveIndexToMergedIndex = new Array<number>(live.turns.length);

  for (let liveIndex = 0; liveIndex < live.turns.length; liveIndex++) {
    const liveTurn = live.turns[liveIndex];
    if (liveTurn === undefined) continue;

    const existing = indexByUserMessage.get(liveTurn.messageId);
    if (existing !== undefined) {
      const baseTurn = turns[existing];
      if (baseTurn === undefined) continue;
      const reply = liveTurn.reply ?? baseTurn.reply;
      const merged: RailTurn = {
        id: baseTurn.id,
        messageId: baseTurn.messageId,
        index: baseTurn.index,
        prompt: liveTurn.prompt || baseTurn.prompt,
        ...(reply !== undefined ? { reply } : {}),
      };
      turns[existing] = merged;
      liveIndexToMergedIndex[liveIndex] = existing;
      continue;
    }

    const nextIndex = turns.length;
    turns.push({ ...liveTurn, index: nextIndex + 1 });
    indexByUserMessage.set(liveTurn.messageId, nextIndex);
    liveIndexToMergedIndex[liveIndex] = nextIndex;
  }

  for (const [messageId, liveIndex] of live.indexByMessage) {
    const mergedIndex = liveIndexToMergedIndex[liveIndex];
    if (mergedIndex !== undefined) {
      indexByMessage.set(messageId, mergedIndex);
    }
  }

  return { turns, indexByMessage };
}
