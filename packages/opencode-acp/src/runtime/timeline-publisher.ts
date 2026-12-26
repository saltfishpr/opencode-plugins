import type { AcpSession, SessionEvent, TimelineItem } from "../acp/index.js";
import { logWarn } from "../log.js";
import type { TimelineDeltaItemTypeDto, TimelinePatchEvent, TimelinePatchOp } from "../rpc.js";

const TEXT_BATCH_WINDOW_MS = 32;

interface BufferedTextDelta {
  readonly seq: number;
  readonly turn: number;
  readonly itemType: TimelineDeltaItemTypeDto;
  textDelta: string;
}

export interface TimelinePublisherOptions {
  readonly opencodeSessionId: string;
  readonly taskId: string;
  readonly epoch: string;
  readonly session: AcpSession;
  readonly emit: (patch: TimelinePatchEvent) => Promise<void> | void;
  readonly projectItem?: (item: TimelineItem) => TimelineItem;
}

/**
 * Publishes `AcpSession` timeline events as incremental `TimelinePatchEvent`s.
 * High-frequency contiguous plain-text deltas are batched over a 32ms window;
 * structural changes and turn completion flush immediately.
 */
export class TimelinePublisher {
  private readonly unsubscribe: () => void;
  private bufferedDeltas: BufferedTextDelta[] = [];
  private bufferedRevision = 0;
  private lastEmittedRevision: number;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private emitChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: TimelinePublisherOptions) {
    this.lastEmittedRevision = options.session.getTimeline().revision;
    this.unsubscribe = options.session.subscribe((event) => {
      this.handleEvent(event);
    });
  }

  flush(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.bufferedDeltas.length === 0) {
      return;
    }

    const ops: TimelinePatchOp[] = this.bufferedDeltas.map((entry) => ({
      kind: "delta",
      seq: entry.seq,
      turn: entry.turn,
      itemType: entry.itemType,
      textDelta: entry.textDelta,
    }));
    const revision = this.bufferedRevision;
    this.bufferedDeltas = [];
    this.bufferedRevision = 0;

    this.enqueueEmit(revision, ops);
  }

  dispose(): void {
    if (this.disposed) return;
    this.flush();
    this.disposed = true;
    this.unsubscribe();
  }

  private handleEvent(event: SessionEvent): void {
    if (this.disposed) return;

    switch (event.type) {
      case "timeline-delta": {
        const isPlainTextDelta =
          event.textDelta !== null &&
          event.block.type === "text" &&
          event.block.annotations == null &&
          event.block._meta == null;

        if (isPlainTextDelta && event.textDelta !== null) {
          const last = this.bufferedDeltas[this.bufferedDeltas.length - 1];
          if (
            last !== undefined &&
            last.seq === event.seq &&
            last.turn === event.turn &&
            last.itemType === event.itemType
          ) {
            last.textDelta += event.textDelta;
          } else {
            this.bufferedDeltas.push({
              seq: event.seq,
              turn: event.turn,
              itemType: event.itemType,
              textDelta: event.textDelta,
            });
          }
          this.bufferedRevision = event.revision;
          this.scheduleFlush();
          return;
        }

        // Flush buffered text deltas at their own revision before emitting a non-text/metadata delta.
        this.flush();
        this.enqueueEmit(event.revision, [
          {
            kind: "delta",
            seq: event.seq,
            turn: event.turn,
            itemType: event.itemType,
            block: event.block,
            ...(event.textDelta !== null ? { textDelta: event.textDelta } : {}),
          },
        ]);
        return;
      }

      case "timeline-append":
        this.flush();
        this.enqueueEmit(event.revision, [
          {
            kind: "append",
            item: this.projectItem(event.item),
          },
        ]);
        return;

      case "timeline-update":
        this.flush();
        this.enqueueEmit(event.revision, [
          {
            kind: "update",
            item: this.projectItem(event.item),
          },
        ]);
        return;

      case "timeline-remove":
        this.flush();
        this.enqueueEmit(event.revision, [
          {
            kind: "remove",
            seq: event.seq,
            itemType: event.itemType,
            ...(event.itemType === "plan" ? { planId: event.planId } : {}),
          },
        ]);
        return;

      case "timeline-replayed":
        this.flush();
        this.lastEmittedRevision = event.timeline.revision;
        return;

      case "prompt-end":
        this.flush();
        return;

      default:
        return;
    }
  }

  private projectItem(item: TimelineItem): TimelineItem {
    return this.options.projectItem === undefined ? item : this.options.projectItem(item);
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, TEXT_BATCH_WINDOW_MS);
    this.flushTimer.unref?.();
  }

  private enqueueEmit(revision: number, ops: TimelinePatchOp[]): void {
    const baseRevision = this.lastEmittedRevision;
    this.lastEmittedRevision = revision;

    const patch: TimelinePatchEvent = {
      opencodeSessionId: this.options.opencodeSessionId,
      taskId: this.options.taskId,
      epoch: this.options.epoch,
      baseRevision,
      revision,
      ops,
    };

    this.emitChain = this.emitChain
      .then(() => this.options.emit(patch))
      .catch((error: unknown) => {
        logWarn("acp", `could not emit timelinePatch for task "${this.options.taskId}": ${error}`);
      });
  }
}
