import type {
  ContentBlockDto,
  TimelineItemDto,
  TimelinePatchEvent,
  TimelinePatchOp,
  TimelineSnapshotDto,
} from "../../src/rpc";

export interface ApplyPatchResult {
  readonly state: TimelineSnapshotDto;
  readonly resync: boolean;
  readonly changedSeqs: readonly number[];
  readonly epochChanged: boolean;
}

export interface ReplayResult {
  readonly state: TimelineSnapshotDto;
  readonly resync: boolean;
}

type DeltaOp = Extract<TimelinePatchOp, { kind: "delta" }>;

function isPlainTextBlock(block: ContentBlockDto): boolean {
  return block.type === "text" && block.annotations == null && block._meta == null;
}

function appendBlock(
  blocks: readonly ContentBlockDto[],
  block: ContentBlockDto,
): { content: ContentBlockDto[]; textDelta: string | null } {
  if (block.type !== "text") return { content: [...blocks, block], textDelta: null };

  if (isPlainTextBlock(block)) {
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.type === "text" && isPlainTextBlock(last)) {
      const next = blocks.slice();
      next[next.length - 1] = { type: "text", text: last.text + block.text };
      return { content: next, textDelta: block.text };
    }
    return { content: [...blocks, { type: "text", text: block.text }], textDelta: block.text };
  }

  return { content: [...blocks, block], textDelta: block.text };
}

function indexForSeq(items: readonly TimelineItemDto[], seq: number): number {
  const last = items[items.length - 1];
  if (last === undefined || last.seq < seq) return items.length;
  if (last.seq === seq) return items.length - 1;

  let low = 0;
  let high = items.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (items[mid]!.seq < seq) low = mid + 1;
    else high = mid;
  }
  return low;
}

function applyDeltaOp(items: TimelineItemDto[], op: DeltaOp): boolean {
  const incoming: ContentBlockDto | null =
    op.block ?? (op.textDelta !== undefined ? { type: "text", text: op.textDelta } : null);
  if (incoming === null) return true;

  const index = indexForSeq(items, op.seq);
  const existing = items[index];
  if (existing?.seq !== op.seq || existing.type !== op.itemType) return false;

  if (existing.type === "compaction") {
    const { content: summary, textDelta } = appendBlock(existing.summary ?? [], incoming);
    items[index] = {
      ...existing,
      summary,
      summaryText: textDelta !== null ? existing.summaryText + textDelta : existing.summaryText,
    };
    return true;
  }

  const { content, textDelta } = appendBlock(existing.content, incoming);
  items[index] = {
    ...existing,
    content,
    text: textDelta !== null ? existing.text + textDelta : existing.text,
  };
  return true;
}

/**
 * Applies a single incremental patch onto a timeline snapshot.
 * Signals `resync: true` without mutating state when a revision gap or missing delta target is detected.
 */
export function applyPatch(state: TimelineSnapshotDto, patch: TimelinePatchEvent): ApplyPatchResult {
  const unchanged: ApplyPatchResult = { state, resync: false, changedSeqs: [], epochChanged: false };
  if (patch.taskId !== state.taskId) return unchanged;

  const sameEpoch = state.epoch === patch.epoch;
  if (sameEpoch && patch.revision <= state.revision) return unchanged;

  if (patch.baseRevision !== undefined) {
    const expectedBase = sameEpoch ? state.revision : 0;
    if (patch.baseRevision !== expectedBase) {
      return { state, resync: true, changedSeqs: [], epochChanged: false };
    }
  }

  const epochChanged = !sameEpoch;
  const items: TimelineItemDto[] = epochChanged ? [] : [...state.items];
  let currentTurn = epochChanged ? 0 : state.currentTurn;
  const loadedFromAgent = epochChanged ? false : state.loadedFromAgent;
  const changed = new Set<number>();

  for (const op of patch.ops) {
    switch (op.kind) {
      case "append":
      case "update": {
        const index = indexForSeq(items, op.item.seq);
        if (items[index]?.seq === op.item.seq) items[index] = op.item;
        else items.splice(index, 0, op.item);
        currentTurn = Math.max(currentTurn, op.item.turn);
        changed.add(op.item.seq);
        break;
      }
      case "delta": {
        if (!applyDeltaOp(items, op)) {
          return { state, resync: true, changedSeqs: [], epochChanged: false };
        }
        currentTurn = Math.max(currentTurn, op.turn);
        changed.add(op.seq);
        break;
      }
      case "remove": {
        const index = indexForSeq(items, op.seq);
        if (items[index]?.seq !== op.seq) break;
        items.splice(index, 1);
        changed.add(op.seq);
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
    state: {
      taskId: state.taskId,
      epoch: patch.epoch,
      revision: patch.revision,
      currentTurn,
      items,
      loadedFromAgent,
    },
    resync: false,
    changedSeqs: [...changed],
    epochChanged,
  };
}

/**
 * Replays patches buffered while a snapshot fetch was in flight.
 * Drops patches belonging to epochs preceding `snapshot.epoch` and revisions already covered by `snapshot`.
 */
export function replayBufferedPatches(
  snapshot: TimelineSnapshotDto,
  buffered: readonly TimelinePatchEvent[],
): ReplayResult {
  const taskPatches = buffered.filter((patch) => patch.taskId === snapshot.taskId);
  if (taskPatches.length === 0) return { state: snapshot, resync: false };

  const firstMatchingIdx = taskPatches.findIndex((patch) => patch.epoch === snapshot.epoch);
  if (firstMatchingIdx === -1) return { state: snapshot, resync: false };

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

  let current = snapshot;
  for (const run of runs) {
    const ordered = [...run.patches].sort((a, b) => a.revision - b.revision);
    for (const patch of ordered) {
      if (patch.epoch === current.epoch && patch.revision <= current.revision) continue;
      const applied = applyPatch(current, patch);
      if (applied.resync) return { state: current, resync: true };
      current = applied.state;
    }
  }

  return { state: current, resync: false };
}
