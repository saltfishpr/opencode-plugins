import { describe, expect, it } from "vitest";

import { AcpSession, type SessionEvent, type TimelineSnapshot, type TimelineToolCallItem } from "../src/acp/index.js";
import type { TimelinePatchEvent } from "../src/rpc.js";
import { TimelinePublisher } from "../src/runtime/timeline-publisher.js";

function makeToolCall(overrides: Partial<TimelineToolCallItem> = {}): TimelineToolCallItem {
  return {
    type: "tool_call",
    seq: 1,
    turn: 1,
    toolCallId: "call-1",
    title: "read_file",
    name: "read_file",
    kind: "read",
    status: "completed",
    content: [],
    locations: [],
    diffs: [],
    terminals: [],
    sessions: [],
    ...overrides,
  };
}

describe("TimelinePublisher projection", () => {
  it("projects appended and updated items but not other timeline events", async () => {
    const listeners = new Set<(event: SessionEvent) => void>();
    const snapshot: TimelineSnapshot = {
      sessionId: "session-1",
      items: [],
      currentTurn: 1,
      revision: 0,
    };
    const session = Object.create(AcpSession.prototype) as AcpSession;
    session.getTimeline = () => snapshot;
    session.subscribe = (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    const emitEvent = (event: SessionEvent): void => {
      for (const listener of listeners) listener(event);
    };

    const projected: TimelineToolCallItem[] = [];
    const patches: TimelinePatchEvent[] = [];
    const publisher = new TimelinePublisher({
      opencodeSessionId: "session-1",
      taskId: "task-1",
      epoch: "epoch-1",
      session,
      projectItem: (item) => {
        if (item.type !== "tool_call") return item;
        projected.push(item);
        return { ...item, title: "projected" };
      },
      emit: (patch) => {
        patches.push(patch);
      },
    });

    const appendItem = makeToolCall({ seq: 1 });
    emitEvent({ type: "timeline-append", item: appendItem, revision: 1 });
    const updateItem = makeToolCall({ seq: 1, title: "updated" });
    emitEvent({ type: "timeline-update", item: updateItem, revision: 2 });
    emitEvent({ type: "timeline-remove", seq: 2, itemType: "plan", planId: "plan-1", revision: 3 });
    emitEvent({
      type: "timeline-delta",
      seq: 1,
      turn: 1,
      itemType: "agent_message",
      block: { type: "image", data: "x", mimeType: "image/png" },
      textDelta: null,
      revision: 4,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(projected).toEqual([appendItem, updateItem]);
    expect(patches).toHaveLength(4);
    expect(patches[0]).toMatchObject({
      baseRevision: 0,
      revision: 1,
      ops: [{ kind: "append", item: { title: "projected" } }],
    });
    expect(patches[1]).toMatchObject({
      baseRevision: 1,
      revision: 2,
      ops: [{ kind: "update", item: { title: "projected" } }],
    });
    expect(patches[2]).toMatchObject({
      baseRevision: 2,
      revision: 3,
      ops: [{ kind: "remove", seq: 2, itemType: "plan", planId: "plan-1" }],
    });
    expect(patches[3]).toMatchObject({
      baseRevision: 3,
      revision: 4,
      ops: [{ kind: "delta", seq: 1, turn: 1, itemType: "agent_message" }],
    });

    publisher.dispose();
    expect(listeners.size).toBe(0);
  });
});
