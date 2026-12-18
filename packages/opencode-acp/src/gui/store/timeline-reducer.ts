import type {
  ContentBlockDto,
  TimelineItemDto,
  TimelinePatchEvent,
  TimelinePatchOp,
  TimelineSnapshotDto,
  TimelineStateDto,
} from "../types";

export function createEmptyTimelineState(taskId: string): TimelineStateDto {
  return {
    taskId,
    epoch: null,
    revision: 0,
    currentTurn: 0,
    items: [],
    loadedFromAgent: false,
  };
}

type TextContentBlockDto = Extract<ContentBlockDto, { type: "text" }>;
type TimelinePatchDeltaOp = Extract<TimelinePatchOp, { kind: "delta" }>;

function hasTextBlockMetadata(block: TextContentBlockDto): boolean {
  return block.annotations != null || block._meta != null;
}

function appendContentBlockDto(
  blocks: readonly ContentBlockDto[],
  block: ContentBlockDto,
): { content: ContentBlockDto[]; textDelta: string | null } {
  if (block.type !== "text") {
    return { content: [...blocks, block], textDelta: null };
  }

  if (!hasTextBlockMetadata(block)) {
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.type === "text" && !hasTextBlockMetadata(last)) {
      const next = blocks.slice();
      next[next.length - 1] = { type: "text", text: last.text + block.text };
      return { content: next, textDelta: block.text };
    }
    return {
      content: [...blocks, { type: "text", text: block.text }],
      textDelta: block.text,
    };
  }

  return { content: [...blocks, block], textDelta: block.text };
}

function resolveDeltaBlock(op: TimelinePatchDeltaOp): ContentBlockDto | null {
  if (op.block !== undefined) return op.block;
  if (op.textDelta !== undefined) return { type: "text", text: op.textDelta };
  return null;
}

function synthesizeDeltaItem(op: TimelinePatchDeltaOp, block: ContentBlockDto): TimelineItemDto {
  const { content, textDelta } = appendContentBlockDto([], block);
  const text = textDelta ?? "";

  switch (op.itemType) {
    case "user_message":
      return {
        type: "user_message",
        seq: op.seq,
        turn: op.turn,
        messageId: null,
        content,
        text,
        optimistic: false,
      };
    case "agent_message":
      return {
        type: "agent_message",
        seq: op.seq,
        turn: op.turn,
        messageId: null,
        content,
        text,
      };
    case "agent_thought":
      return {
        type: "agent_thought",
        seq: op.seq,
        turn: op.turn,
        messageId: null,
        content,
        text,
      };
    case "session_message":
      return {
        type: "session_message",
        seq: op.seq,
        turn: op.turn,
        messageId: "",
        senderSessionId: null,
        recipientSessionId: null,
        senderMessageId: null,
        recipientMessageId: null,
        content,
        text,
      };
    case "compaction":
      return {
        type: "compaction",
        seq: op.seq,
        turn: op.turn,
        compactionId: "",
        status: "in_progress",
        summary: content,
        summaryText: text,
        error: null,
      };
  }
}

function indexForSeq(items: readonly TimelineItemDto[], seq: number): number {
  const last = items[items.length - 1];
  if (last === undefined || last.seq < seq) return items.length;
  if (last.seq === seq) return items.length - 1;

  let low = 0;
  let high = items.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (items[mid]!.seq < seq) low = mid + 1;
    else high = mid;
  }
  return low;
}

function applyDeltaOp(items: TimelineItemDto[], op: TimelinePatchDeltaOp): void {
  const incomingBlock = resolveDeltaBlock(op);
  if (incomingBlock === null) return;

  const index = indexForSeq(items, op.seq);
  const existing = items[index];
  if (existing?.seq !== op.seq) {
    items.splice(index, 0, synthesizeDeltaItem(op, incomingBlock));
    return;
  }
  if (existing.type !== op.itemType) return;

  if (existing.type === "compaction") {
    const { content: summary, textDelta } = appendContentBlockDto(existing.summary ?? [], incomingBlock);
    items[index] = {
      ...existing,
      summary,
      summaryText: textDelta !== null ? existing.summaryText + textDelta : existing.summaryText,
    };
    return;
  }

  const { content, textDelta } = appendContentBlockDto(existing.content, incomingBlock);
  items[index] = {
    ...existing,
    content,
    text: textDelta !== null ? existing.text + textDelta : existing.text,
  };
}

export function applyTimelinePatch(state: TimelineSnapshotDto, patch: TimelinePatchEvent): TimelineSnapshotDto;
export function applyTimelinePatch(state: TimelineStateDto, patch: TimelinePatchEvent): TimelineStateDto;
export function applyTimelinePatch(state: TimelineStateDto, patch: TimelinePatchEvent): TimelineStateDto {
  if (patch.taskId !== state.taskId) return state;

  const sameEpoch = state.epoch === patch.epoch;
  if (sameEpoch && patch.revision <= state.revision) return state;

  const epochChanged = state.epoch !== null && !sameEpoch;
  const items: TimelineItemDto[] = epochChanged ? [] : [...state.items];

  let currentTurn = epochChanged ? 0 : state.currentTurn;
  const loadedFromAgent = epochChanged ? false : state.loadedFromAgent;

  for (const op of patch.ops) {
    switch (op.kind) {
      case "append":
      case "update": {
        const index = indexForSeq(items, op.item.seq);
        if (items[index]?.seq === op.item.seq) items[index] = op.item;
        else items.splice(index, 0, op.item);
        currentTurn = Math.max(currentTurn, op.item.turn);
        break;
      }
      case "delta":
        applyDeltaOp(items, op);
        currentTurn = Math.max(currentTurn, op.turn);
        break;
      case "remove": {
        const index = indexForSeq(items, op.seq);
        if (items[index]?.seq !== op.seq) break;
        items.splice(index, 1);
        if (op.itemType === "user_message") {
          const lastItem = items[items.length - 1];
          if (lastItem === undefined || lastItem.turn < currentTurn) {
            currentTurn = Math.max(0, currentTurn - 1);
          }
        }
        break;
      }
    }
  }

  return {
    taskId: state.taskId,
    epoch: patch.epoch,
    revision: patch.revision,
    currentTurn,
    items,
    loadedFromAgent,
  };
}

export function mergeTimelineHistory(
  snapshot: TimelineSnapshotDto,
  bufferedPatches: readonly TimelinePatchEvent[],
): TimelineSnapshotDto {
  const taskPatches = bufferedPatches.filter((patch) => patch.taskId === snapshot.taskId);
  if (taskPatches.length === 0) return snapshot;

  const firstMatchingIdx = taskPatches.findIndex((patch) => patch.epoch === snapshot.epoch);
  if (firstMatchingIdx === -1) return snapshot;

  const runs: { epoch: string; patches: TimelinePatchEvent[] }[] = [];
  for (let i = firstMatchingIdx; i < taskPatches.length; i += 1) {
    const patch = taskPatches[i]!;
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun.epoch === patch.epoch) {
      lastRun.patches.push(patch);
    } else {
      runs.push({ epoch: patch.epoch, patches: [patch] });
    }
  }

  let merged: TimelineSnapshotDto = snapshot;
  for (const run of runs) {
    const ordered = [...run.patches].sort((a, b) => a.revision - b.revision);
    for (const patch of ordered) {
      if (patch.epoch === merged.epoch && patch.revision <= merged.revision) continue;
      merged = applyTimelinePatch(merged, patch);
    }
  }

  return merged;
}
