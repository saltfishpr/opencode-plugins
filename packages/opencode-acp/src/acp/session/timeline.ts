import type {
  CompactionStatus,
  CompactionSummaryChunk,
  CompactionUpdate,
  ContentBlock,
  ContentChunk,
  Diff,
  Plan,
  PlanRemoved,
  PlanUpdate,
  SessionMessage,
  SessionMessageChunk,
  SessionReference,
  SessionUpdate,
  Terminal,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk";

import type {
  TimelineAgentMessageItem,
  TimelineAgentThoughtItem,
  TimelineCompactionItem,
  TimelineDeltaItemType,
  TimelineEvent,
  TimelineItem,
  TimelinePlanData,
  TimelinePlanItem,
  TimelineSessionMessageItem,
  TimelineSnapshot,
  TimelineToolCallItem,
  TimelineUserMessageItem,
} from "../types/public.js";
import { appendContentBlock, cloneContentBlocks, extractContentText } from "./content.js";

type SegmentMessageType = "user_message" | "agent_message" | "agent_thought";

interface MutableUserMessageItem {
  readonly type: "user_message";
  readonly seq: number;
  readonly turn: number;
  messageId: string | null;
  content: ContentBlock[];
  text: string;
  optimistic: boolean;
}

interface MutableAgentMessageItem {
  readonly type: "agent_message";
  readonly seq: number;
  readonly turn: number;
  messageId: string | null;
  content: ContentBlock[];
  text: string;
}

interface MutableAgentThoughtItem {
  readonly type: "agent_thought";
  readonly seq: number;
  readonly turn: number;
  messageId: string | null;
  content: ContentBlock[];
  text: string;
}

interface MutableSessionMessageItem {
  readonly type: "session_message";
  readonly seq: number;
  readonly turn: number;
  readonly messageId: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
  content: ContentBlock[];
  text: string;
}

interface MutableToolCallItem {
  readonly type: "tool_call";
  readonly seq: number;
  readonly turn: number;
  readonly toolCallId: string;
  title: string | null;
  name: string | null;
  kind: ToolKind | null;
  status: ToolCallStatus | null;
  content: ToolCallContent[];
  locations: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  diffs: Diff[];
  terminals: Terminal[];
  sessions: SessionReference[];
}

interface MutablePlanItem {
  readonly type: "plan";
  readonly seq: number;
  readonly turn: number;
  readonly planId: string | null;
  plan: TimelinePlanData;
}

interface MutableCompactionItem {
  readonly type: "compaction";
  readonly seq: number;
  readonly turn: number;
  readonly compactionId: string;
  status: CompactionStatus;
  summary: ContentBlock[] | null;
  summaryText: string;
  error: string | null;
}

type MutableTimelineItem =
  | MutableUserMessageItem
  | MutableAgentMessageItem
  | MutableAgentThoughtItem
  | MutableSessionMessageItem
  | MutableToolCallItem
  | MutablePlanItem
  | MutableCompactionItem;

export interface TimelineApplyResult {
  readonly changed: boolean;
  readonly events: TimelineEvent[];
}

function protocolKey(namespace: string, id: string | number): string {
  return `${namespace}\u0000${id}`;
}

function protocolKeyOf(item: MutableTimelineItem): string | null {
  switch (item.type) {
    case "user_message":
    case "agent_message":
    case "agent_thought":
      return item.messageId !== null ? protocolKey(item.type, item.messageId) : null;
    case "session_message":
      return protocolKey("session_message", item.messageId);
    case "tool_call":
      return protocolKey("tool_call", item.toolCallId);
    case "compaction":
      return protocolKey("compaction", item.compactionId);
    case "plan":
      return item.planId !== null ? protocolKey("plan", item.planId) : protocolKey("legacy_plan", item.turn);
  }
}

function coalesceBlocks(blocks: readonly ContentBlock[]): ContentBlock[] {
  const result: ContentBlock[] = [];
  for (const block of blocks) {
    appendContentBlock(result, block);
  }
  return result;
}

function toolCallDiffs(content: readonly ToolCallContent[]): Diff[] {
  return content
    .filter((item): item is Diff & { type: "diff" } => item.type === "diff")
    .map((item) => ({
      path: item.path,
      oldText: item.oldText ?? null,
      newText: item.newText,
      ...(item._meta ? { _meta: item._meta } : {}),
    }));
}

function toolCallTerminals(content: readonly ToolCallContent[]): Terminal[] {
  return content
    .filter((item): item is Terminal & { type: "terminal" } => item.type === "terminal")
    .map((item) => ({
      terminalId: item.terminalId,
      ...(item._meta ? { _meta: item._meta } : {}),
    }));
}

function toolCallSessions(content: readonly ToolCallContent[]): SessionReference[] {
  return content
    .filter((item): item is SessionReference & { type: "session" } => item.type === "session")
    .map((item) => ({
      sessionId: item.sessionId,
      ...(item._meta ? { _meta: item._meta } : {}),
    }));
}

function buildPlanData(plan: PlanUpdate["plan"]): TimelinePlanData {
  if (plan.type === "items") {
    return { type: "items", entries: [...plan.entries] };
  }
  return {
    type: "markdown",
    content: plan.content,
    path: plan.path ?? null,
  };
}

function snapshotItem(item: MutableTimelineItem): TimelineItem {
  switch (item.type) {
    case "user_message": {
      const snapshot: TimelineUserMessageItem = {
        type: "user_message",
        seq: item.seq,
        turn: item.turn,
        messageId: item.messageId,
        content: cloneContentBlocks(item.content),
        text: item.text,
        optimistic: item.optimistic,
      };
      return snapshot;
    }
    case "agent_message": {
      const snapshot: TimelineAgentMessageItem = {
        type: "agent_message",
        seq: item.seq,
        turn: item.turn,
        messageId: item.messageId,
        content: cloneContentBlocks(item.content),
        text: item.text,
      };
      return snapshot;
    }
    case "agent_thought": {
      const snapshot: TimelineAgentThoughtItem = {
        type: "agent_thought",
        seq: item.seq,
        turn: item.turn,
        messageId: item.messageId,
        content: cloneContentBlocks(item.content),
        text: item.text,
      };
      return snapshot;
    }
    case "session_message": {
      const snapshot: TimelineSessionMessageItem = {
        type: "session_message",
        seq: item.seq,
        turn: item.turn,
        messageId: item.messageId,
        senderSessionId: item.senderSessionId,
        recipientSessionId: item.recipientSessionId,
        senderMessageId: item.senderMessageId,
        recipientMessageId: item.recipientMessageId,
        content: cloneContentBlocks(item.content),
        text: item.text,
      };
      return snapshot;
    }
    case "tool_call": {
      const snapshot: TimelineToolCallItem = {
        type: "tool_call",
        seq: item.seq,
        turn: item.turn,
        toolCallId: item.toolCallId,
        title: item.title,
        name: item.name,
        kind: item.kind,
        status: item.status,
        content: [...item.content],
        locations: [...item.locations],
        ...(item.rawInput !== undefined ? { rawInput: item.rawInput } : {}),
        ...(item.rawOutput !== undefined ? { rawOutput: item.rawOutput } : {}),
        diffs: [...item.diffs],
        terminals: [...item.terminals],
        sessions: [...item.sessions],
      };
      return snapshot;
    }
    case "plan": {
      const snapshot: TimelinePlanItem = {
        type: "plan",
        seq: item.seq,
        turn: item.turn,
        planId: item.planId,
        plan:
          item.plan.type === "items"
            ? { type: "items", entries: [...item.plan.entries] }
            : { type: "markdown", content: item.plan.content, path: item.plan.path },
      };
      return snapshot;
    }
    case "compaction": {
      const snapshot: TimelineCompactionItem = {
        type: "compaction",
        seq: item.seq,
        turn: item.turn,
        compactionId: item.compactionId,
        status: item.status,
        summary: item.summary ? cloneContentBlocks(item.summary) : null,
        summaryText: item.summaryText,
        error: item.error,
      };
      return snapshot;
    }
  }
}

export class TimelineState {
  private readonly items: MutableTimelineItem[] = [];
  private readonly frozenItems: (TimelineItem | null)[] = [];
  private readonly indexBySeq = new Map<number, number>();
  private readonly indexByKey = new Map<string, number>();

  // 一律保存不变的 seq，避免 removeAt() 压缩数组后出现悬空下标。
  private activeSegment: { type: SegmentMessageType; seq: number } | null = null;
  private pendingUser: { seq: number; awaitingFirstChunk: boolean } | null = null;

  private nextSeq = 1;
  private currentTurn = 0;
  revision = 0;
  private snapshotCache: { revision: number; snapshot: TimelineSnapshot } | null = null;

  getSnapshot(sessionId: string): TimelineSnapshot {
    if (this.snapshotCache?.revision === this.revision) {
      return this.snapshotCache.snapshot;
    }

    const items: TimelineItem[] = new Array(this.items.length);
    for (let i = 0; i < this.items.length; i += 1) {
      items[i] = this.getOrBuildItemSnapshot(i);
    }

    const snapshot: TimelineSnapshot = Object.freeze({
      sessionId,
      items: Object.freeze(items),
      currentTurn: this.currentTurn,
      revision: this.revision,
    });
    this.snapshotCache = { revision: this.revision, snapshot };
    return snapshot;
  }

  getItem(seq: number): TimelineItem | undefined {
    const idx = this.indexBySeq.get(seq);
    if (idx === undefined) {
      return undefined;
    }
    return this.getOrBuildItemSnapshot(idx);
  }

  closeActiveSegment(): void {
    this.activeSegment = null;
  }

  beginPrompt(blocks: readonly ContentBlock[]): TimelineEvent {
    this.currentTurn += 1;
    // beginPrompt 不设置 activeSegment，由 pendingUser 独立承接回显，避免残留指向带 ID 条目。
    this.activeSegment = null;

    const content = coalesceBlocks(blocks);
    const item: MutableUserMessageItem = {
      type: "user_message",
      seq: this.nextSeq,
      turn: this.currentTurn,
      messageId: null,
      content,
      text: extractContentText(content),
      optimistic: true,
    };
    this.nextSeq += 1;

    const idx = this.pushItem(item);
    this.pendingUser = { seq: item.seq, awaitingFirstChunk: true };
    this.touch();

    return {
      type: "timeline-append",
      item: this.getOrBuildItemSnapshot(idx),
      revision: this.revision,
    };
  }

  endPrompt(failed = false): TimelineEvent[] {
    this.activeSegment = null;
    if (!this.pendingUser) {
      return [];
    }

    const { seq, awaitingFirstChunk } = this.pendingUser;
    this.pendingUser = null;

    const idx = this.indexBySeq.get(seq);
    if (idx === undefined) {
      return [];
    }

    const item = this.items[idx];
    if (!item || item.type !== "user_message" || !item.optimistic) {
      return [];
    }

    // prompt() 立即失败且从未收到回显或回复条目时，回滚未送达的乐观消息，防止重试重复。
    if (failed && awaitingFirstChunk) {
      this.removeAt(idx);
      const lastItem = this.items[this.items.length - 1];
      if (!lastItem || lastItem.turn < this.currentTurn) {
        this.currentTurn = Math.max(0, this.currentTurn - 1);
      }
      this.touch();
      return [
        {
          type: "timeline-remove",
          seq,
          itemType: "user_message",
          revision: this.revision,
        },
      ];
    }

    item.optimistic = false;
    this.markDirty(idx);
    return [
      {
        type: "timeline-update",
        item: this.getOrBuildItemSnapshot(idx),
        revision: this.revision,
      },
    ];
  }

  applyUpdate(update: SessionUpdate, emitEvents: boolean): TimelineApplyResult {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        return this.applyUserMessageChunk(update, emitEvents);
      case "agent_message_chunk":
        return this.applyMessageChunk(update, "agent_message", emitEvents);
      case "agent_thought_chunk":
        return this.applyMessageChunk(update, "agent_thought", emitEvents);
      case "tool_call":
        return this.applyToolCall(update, emitEvents);
      case "tool_call_update":
        return this.applyToolCallUpdate(update, emitEvents);
      case "plan":
        return this.applyLegacyPlan(update, emitEvents);
      case "plan_update":
        return this.applyPlanUpdate(update, emitEvents);
      case "plan_removed":
        return this.applyPlanRemoved(update, emitEvents);
      case "compaction_update":
        return this.applyCompactionUpdate(update, emitEvents);
      case "compaction_summary_chunk":
        return this.applyCompactionSummaryChunk(update, emitEvents);
      case "session_message":
        return this.applySessionMessage(update, emitEvents);
      case "session_message_chunk":
        return this.applySessionMessageChunk(update, emitEvents);
      default:
        return { changed: false, events: [] };
    }
  }

  private applyUserMessageChunk(update: ContentChunk, emitEvents: boolean): TimelineApplyResult {
    const messageId = update.messageId ?? null;

    if (this.pendingUser !== null) {
      const pendingIdx = this.indexBySeq.get(this.pendingUser.seq);
      if (pendingIdx === undefined) {
        this.pendingUser = null;
      } else {
        const pending = this.items[pendingIdx] as MutableUserMessageItem;

        if (this.pendingUser.awaitingFirstChunk) {
          // 历史已存在的 messageId 属于旧用户消息，直接走常规原位追加，不覆盖当前乐观消息。
          if (messageId !== null && this.indexByKey.has(protocolKey("user_message", messageId))) {
            return this.applyMessageChunk(update, "user_message", emitEvents);
          }

          const content: ContentBlock[] = [];
          appendContentBlock(content, update.content);
          pending.content = content;
          pending.text = extractContentText(content);
          pending.optimistic = false;
          this.pendingUser.awaitingFirstChunk = false;

          if (messageId !== null) {
            pending.messageId = messageId;
            this.indexByKey.set(protocolKey("user_message", messageId), pendingIdx);
          }

          this.markDirty(pendingIdx);
          return {
            changed: true,
            events: emitEvents
              ? [{ type: "timeline-update", item: this.getOrBuildItemSnapshot(pendingIdx), revision: this.revision }]
              : [],
          };
        }

        if (pending.messageId !== null) {
          if (messageId === pending.messageId) {
            return this.appendDeltaToMessage(pendingIdx, pending, update.content, "user_message", emitEvents);
          }
          // 已绑定 messageId 后收到无 ID 或不同 ID，关闭 pendingUser 按常规规则新建条目。
          this.pendingUser = null;
        } else if (messageId === null) {
          return this.appendDeltaToMessage(pendingIdx, pending, update.content, "user_message", emitEvents);
        } else {
          const key = protocolKey("user_message", messageId);
          if (!this.indexByKey.has(key)) {
            pending.messageId = messageId;
            this.indexByKey.set(key, pendingIdx);
            return this.appendDeltaToMessage(pendingIdx, pending, update.content, "user_message", emitEvents);
          }
          this.pendingUser = null;
        }
      }
    }

    return this.applyMessageChunk(update, "user_message", emitEvents);
  }

  private applyMessageChunk(update: ContentChunk, type: SegmentMessageType, emitEvents: boolean): TimelineApplyResult {
    const events: TimelineEvent[] = [];
    const messageId = update.messageId ?? null;

    if (messageId !== null) {
      const key = protocolKey(type, messageId);
      const existingIdx = this.indexByKey.get(key);
      if (existingIdx !== undefined) {
        const existing = this.items[existingIdx] as
          MutableUserMessageItem | MutableAgentMessageItem | MutableAgentThoughtItem;
        if (type !== "user_message" && existing.turn >= this.currentTurn) {
          this.confirmPendingUser(events, emitEvents);
        }
        const deltaResult = this.appendDeltaToMessage(existingIdx, existing, update.content, type, emitEvents);
        events.push(...deltaResult.events);
        return { changed: true, events };
      }

      if (type !== "user_message") {
        this.confirmPendingUser(events, emitEvents);
      }
      if (type === "user_message") {
        this.currentTurn += 1;
      }
      const content: ContentBlock[] = [];
      appendContentBlock(content, update.content);
      const item = this.createMessageItem(type, messageId, content);
      const idx = this.pushItem(item);
      // 带 ID 新建后清空 activeSegment，防止后续无 ID chunk 误混入带 ID 条目。
      this.activeSegment = null;
      this.touch();

      if (emitEvents) {
        events.push({
          type: "timeline-append",
          item: this.getOrBuildItemSnapshot(idx),
          revision: this.revision,
        });
      }
      return { changed: true, events };
    }

    if (type !== "user_message") {
      this.confirmPendingUser(events, emitEvents);
    }

    if (this.activeSegment !== null && this.activeSegment.type === type) {
      const activeIdx = this.indexBySeq.get(this.activeSegment.seq);
      if (activeIdx !== undefined) {
        const active = this.items[activeIdx] as
          MutableUserMessageItem | MutableAgentMessageItem | MutableAgentThoughtItem;
        const deltaResult = this.appendDeltaToMessage(activeIdx, active, update.content, type, emitEvents);
        events.push(...deltaResult.events);
        return { changed: true, events };
      }
      this.activeSegment = null;
    }

    if (type === "user_message") {
      this.currentTurn += 1;
    }
    const content: ContentBlock[] = [];
    appendContentBlock(content, update.content);
    const item = this.createMessageItem(type, null, content);
    const idx = this.pushItem(item);
    this.activeSegment = { type, seq: item.seq };
    this.touch();

    if (emitEvents) {
      events.push({
        type: "timeline-append",
        item: this.getOrBuildItemSnapshot(idx),
        revision: this.revision,
      });
    }
    return { changed: true, events };
  }

  private applyToolCall(update: ToolCall, emitEvents: boolean): TimelineApplyResult {
    const events: TimelineEvent[] = [];
    const key = protocolKey("tool_call", update.toolCallId);
    const existingIdx = this.indexByKey.get(key);
    const confirmed =
      existingIdx === undefined || this.items[existingIdx]!.turn >= this.currentTurn
        ? this.confirmPendingUser(events, emitEvents)
        : false;

    if (existingIdx === undefined) {
      const content = update.content ? [...update.content] : [];
      const item: MutableToolCallItem = {
        type: "tool_call",
        seq: this.nextSeq,
        turn: this.currentTurn,
        toolCallId: update.toolCallId,
        title: update.title,
        name: update.name ?? null,
        kind: update.kind ?? null,
        status: update.status ?? null,
        content,
        locations: update.locations ? [...update.locations] : [],
        ...(update.rawInput !== undefined && update.rawInput !== null ? { rawInput: update.rawInput } : {}),
        ...(update.rawOutput !== undefined && update.rawOutput !== null ? { rawOutput: update.rawOutput } : {}),
        diffs: toolCallDiffs(content),
        terminals: toolCallTerminals(content),
        sessions: toolCallSessions(content),
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      if (emitEvents) {
        events.push({
          type: "timeline-append",
          item: this.getOrBuildItemSnapshot(idx),
          revision: this.revision,
        });
      }
      return { changed: true, events };
    }

    const item = this.items[existingIdx] as MutableToolCallItem;
    let changed = false;

    if (item.title !== update.title) {
      item.title = update.title;
      changed = true;
    }
    if (update.name != null && item.name !== update.name) {
      item.name = update.name;
      changed = true;
    }
    if (update.kind != null && item.kind !== update.kind) {
      item.kind = update.kind;
      changed = true;
    }
    if (update.status != null && item.status !== update.status) {
      item.status = update.status;
      changed = true;
    }
    if (update.content != null) {
      item.content = [...update.content];
      item.diffs = toolCallDiffs(item.content);
      item.terminals = toolCallTerminals(item.content);
      item.sessions = toolCallSessions(item.content);
      changed = true;
    }
    if (update.locations != null) {
      item.locations = [...update.locations];
      changed = true;
    }
    if (update.rawInput !== undefined && update.rawInput !== null) {
      item.rawInput = update.rawInput;
      changed = true;
    }
    if (update.rawOutput !== undefined && update.rawOutput !== null) {
      item.rawOutput = update.rawOutput;
      changed = true;
    }

    if (changed) {
      this.markDirty(existingIdx);
      if (emitEvents) {
        events.push({
          type: "timeline-update",
          item: this.getOrBuildItemSnapshot(existingIdx),
          revision: this.revision,
        });
      }
    }

    return { changed: changed || confirmed, events };
  }

  private applyToolCallUpdate(update: ToolCallUpdate, emitEvents: boolean): TimelineApplyResult {
    const events: TimelineEvent[] = [];
    const key = protocolKey("tool_call", update.toolCallId);
    const existingIdx = this.indexByKey.get(key);
    // 对更早轮次后台工具的原位更新不得抢先确认当前轮的乐观用户消息。
    const confirmed =
      existingIdx === undefined || this.items[existingIdx]!.turn >= this.currentTurn
        ? this.confirmPendingUser(events, emitEvents)
        : false;

    if (existingIdx === undefined) {
      const content = update.content != null ? [...update.content] : [];
      const item: MutableToolCallItem = {
        type: "tool_call",
        seq: this.nextSeq,
        turn: this.currentTurn,
        toolCallId: update.toolCallId,
        title: update.title ?? null,
        name: update.name ?? null,
        kind: update.kind ?? null,
        status: update.status ?? null,
        content,
        locations: update.locations != null ? [...update.locations] : [],
        ...(update.rawInput !== undefined && update.rawInput !== null ? { rawInput: update.rawInput } : {}),
        ...(update.rawOutput !== undefined && update.rawOutput !== null ? { rawOutput: update.rawOutput } : {}),
        diffs: toolCallDiffs(content),
        terminals: toolCallTerminals(content),
        sessions: toolCallSessions(content),
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      if (emitEvents) {
        events.push({
          type: "timeline-append",
          item: this.getOrBuildItemSnapshot(idx),
          revision: this.revision,
        });
      }
      return { changed: true, events };
    }

    const item = this.items[existingIdx] as MutableToolCallItem;
    let changed = false;

    if (update.kind != null && item.kind !== update.kind) {
      item.kind = update.kind;
      changed = true;
    }
    if (update.status != null && item.status !== update.status) {
      item.status = update.status;
      changed = true;
    }
    if (update.title != null && item.title !== update.title) {
      item.title = update.title;
      changed = true;
    }
    if (update.name != null && item.name !== update.name) {
      item.name = update.name;
      changed = true;
    }
    if (update.content != null) {
      item.content = [...update.content];
      item.diffs = toolCallDiffs(item.content);
      item.terminals = toolCallTerminals(item.content);
      item.sessions = toolCallSessions(item.content);
      changed = true;
    }
    if (update.locations != null) {
      item.locations = [...update.locations];
      changed = true;
    }
    if (update.rawInput !== undefined && update.rawInput !== null) {
      item.rawInput = update.rawInput;
      changed = true;
    }
    if (update.rawOutput !== undefined && update.rawOutput !== null) {
      item.rawOutput = update.rawOutput;
      changed = true;
    }

    if (changed) {
      this.markDirty(existingIdx);
      if (emitEvents) {
        events.push({
          type: "timeline-update",
          item: this.getOrBuildItemSnapshot(existingIdx),
          revision: this.revision,
        });
      }
    }

    return { changed: changed || confirmed, events };
  }

  private applyLegacyPlan(update: Plan, emitEvents: boolean): TimelineApplyResult {
    const key = protocolKey("legacy_plan", this.currentTurn);
    const existingIdx = this.indexByKey.get(key);
    const planData: TimelinePlanData = { type: "items", entries: [...update.entries] };

    if (existingIdx === undefined) {
      const item: MutablePlanItem = {
        type: "plan",
        seq: this.nextSeq,
        turn: this.currentTurn,
        planId: null,
        plan: planData,
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      return {
        changed: true,
        events: emitEvents
          ? [{ type: "timeline-append", item: this.getOrBuildItemSnapshot(idx), revision: this.revision }]
          : [],
      };
    }

    const item = this.items[existingIdx] as MutablePlanItem;
    item.plan = planData;
    this.markDirty(existingIdx);

    return {
      changed: true,
      events: emitEvents
        ? [{ type: "timeline-update", item: this.getOrBuildItemSnapshot(existingIdx), revision: this.revision }]
        : [],
    };
  }

  private applyPlanUpdate(update: PlanUpdate, emitEvents: boolean): TimelineApplyResult {
    const planId = update.plan.planId;
    const key = protocolKey("plan", planId);
    const existingIdx = this.indexByKey.get(key);
    const planData = buildPlanData(update.plan);

    if (existingIdx === undefined) {
      const item: MutablePlanItem = {
        type: "plan",
        seq: this.nextSeq,
        turn: this.currentTurn,
        planId,
        plan: planData,
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      return {
        changed: true,
        events: emitEvents
          ? [{ type: "timeline-append", item: this.getOrBuildItemSnapshot(idx), revision: this.revision }]
          : [],
      };
    }

    const item = this.items[existingIdx] as MutablePlanItem;
    item.plan = planData;
    this.markDirty(existingIdx);

    return {
      changed: true,
      events: emitEvents
        ? [{ type: "timeline-update", item: this.getOrBuildItemSnapshot(existingIdx), revision: this.revision }]
        : [],
    };
  }

  private applyPlanRemoved(update: PlanRemoved, emitEvents: boolean): TimelineApplyResult {
    const key = protocolKey("plan", update.planId);
    const existingIdx = this.indexByKey.get(key);
    if (existingIdx === undefined) {
      return { changed: false, events: [] };
    }

    const removed = this.removeAt(existingIdx);
    this.touch();

    return {
      changed: true,
      events: emitEvents
        ? [
            {
              type: "timeline-remove",
              seq: removed.seq,
              itemType: "plan",
              planId: update.planId,
              revision: this.revision,
            },
          ]
        : [],
    };
  }

  private applyCompactionUpdate(update: CompactionUpdate, emitEvents: boolean): TimelineApplyResult {
    const key = protocolKey("compaction", update.compactionId);
    const existingIdx = this.indexByKey.get(key);

    if (existingIdx === undefined) {
      const summary =
        update.summary !== undefined && update.summary !== null && update.summary.length > 0
          ? coalesceBlocks(update.summary)
          : null;
      const item: MutableCompactionItem = {
        type: "compaction",
        seq: this.nextSeq,
        turn: this.currentTurn,
        compactionId: update.compactionId,
        status: update.status,
        summary,
        summaryText: summary ? extractContentText(summary) : "",
        error: update.error !== undefined ? update.error : null,
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      return {
        changed: true,
        events: emitEvents
          ? [{ type: "timeline-append", item: this.getOrBuildItemSnapshot(idx), revision: this.revision }]
          : [],
      };
    }

    const item = this.items[existingIdx] as MutableCompactionItem;
    item.status = update.status;

    if (update.summary !== undefined) {
      if (update.summary === null || update.summary.length === 0) {
        item.summary = null;
        item.summaryText = "";
      } else {
        item.summary = coalesceBlocks(update.summary);
        item.summaryText = extractContentText(item.summary);
      }
    }
    if (update.error !== undefined) {
      item.error = update.error;
    }

    this.markDirty(existingIdx);
    return {
      changed: true,
      events: emitEvents
        ? [{ type: "timeline-update", item: this.getOrBuildItemSnapshot(existingIdx), revision: this.revision }]
        : [],
    };
  }

  private applyCompactionSummaryChunk(update: CompactionSummaryChunk, emitEvents: boolean): TimelineApplyResult {
    const key = protocolKey("compaction", update.compactionId);
    const existingIdx = this.indexByKey.get(key);

    if (existingIdx === undefined) {
      const summary: ContentBlock[] = [];
      appendContentBlock(summary, update.content);
      const item: MutableCompactionItem = {
        type: "compaction",
        seq: this.nextSeq,
        turn: this.currentTurn,
        compactionId: update.compactionId,
        status: "in_progress",
        summary,
        summaryText: extractContentText(summary),
        error: null,
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      return {
        changed: true,
        events: emitEvents
          ? [{ type: "timeline-append", item: this.getOrBuildItemSnapshot(idx), revision: this.revision }]
          : [],
      };
    }

    const item = this.items[existingIdx] as MutableCompactionItem;
    if (item.summary === null) {
      item.summary = [];
    }
    const textDelta = appendContentBlock(item.summary, update.content);
    if (textDelta !== null) {
      item.summaryText += textDelta;
    }
    this.markDirty(existingIdx);

    return {
      changed: true,
      events: emitEvents
        ? [
            {
              type: "timeline-delta",
              seq: item.seq,
              turn: item.turn,
              itemType: "compaction",
              block: update.content,
              textDelta,
              revision: this.revision,
            },
          ]
        : [],
    };
  }

  private applySessionMessage(update: SessionMessage, emitEvents: boolean): TimelineApplyResult {
    const events: TimelineEvent[] = [];
    const key = protocolKey("session_message", update.messageId);
    const existingIdx = this.indexByKey.get(key);
    if (existingIdx === undefined || this.items[existingIdx]!.turn >= this.currentTurn) {
      this.confirmPendingUser(events, emitEvents);
    }

    if (existingIdx === undefined) {
      const content =
        update.content !== undefined && update.content !== null && update.content.length > 0
          ? coalesceBlocks(update.content)
          : [];
      const item: MutableSessionMessageItem = {
        type: "session_message",
        seq: this.nextSeq,
        turn: this.currentTurn,
        messageId: update.messageId,
        senderSessionId: update.senderSessionId !== undefined ? update.senderSessionId : null,
        recipientSessionId: update.recipientSessionId !== undefined ? update.recipientSessionId : null,
        senderMessageId: update.senderMessageId !== undefined ? update.senderMessageId : null,
        recipientMessageId: update.recipientMessageId !== undefined ? update.recipientMessageId : null,
        content,
        text: extractContentText(content),
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      if (emitEvents) {
        events.push({
          type: "timeline-append",
          item: this.getOrBuildItemSnapshot(idx),
          revision: this.revision,
        });
      }
      return { changed: true, events };
    }

    const item = this.items[existingIdx] as MutableSessionMessageItem;
    if (update.senderSessionId !== undefined) {
      item.senderSessionId = update.senderSessionId;
    }
    if (update.recipientSessionId !== undefined) {
      item.recipientSessionId = update.recipientSessionId;
    }
    if (update.senderMessageId !== undefined) {
      item.senderMessageId = update.senderMessageId;
    }
    if (update.recipientMessageId !== undefined) {
      item.recipientMessageId = update.recipientMessageId;
    }
    if (update.content !== undefined) {
      if (update.content === null || update.content.length === 0) {
        item.content = [];
        item.text = "";
      } else {
        item.content = coalesceBlocks(update.content);
        item.text = extractContentText(item.content);
      }
    }

    this.markDirty(existingIdx);
    if (emitEvents) {
      events.push({
        type: "timeline-update",
        item: this.getOrBuildItemSnapshot(existingIdx),
        revision: this.revision,
      });
    }
    return { changed: true, events };
  }

  private applySessionMessageChunk(update: SessionMessageChunk, emitEvents: boolean): TimelineApplyResult {
    const events: TimelineEvent[] = [];
    const key = protocolKey("session_message", update.messageId);
    const existingIdx = this.indexByKey.get(key);
    if (existingIdx === undefined || this.items[existingIdx]!.turn >= this.currentTurn) {
      this.confirmPendingUser(events, emitEvents);
    }

    if (existingIdx === undefined) {
      const content: ContentBlock[] = [];
      appendContentBlock(content, update.content);
      const item: MutableSessionMessageItem = {
        type: "session_message",
        seq: this.nextSeq,
        turn: this.currentTurn,
        messageId: update.messageId,
        senderSessionId: null,
        recipientSessionId: null,
        senderMessageId: null,
        recipientMessageId: null,
        content,
        text: extractContentText(content),
      };
      this.nextSeq += 1;

      const idx = this.pushItem(item);
      this.activeSegment = null;
      this.touch();

      if (emitEvents) {
        events.push({
          type: "timeline-append",
          item: this.getOrBuildItemSnapshot(idx),
          revision: this.revision,
        });
      }
      return { changed: true, events };
    }

    const item = this.items[existingIdx] as MutableSessionMessageItem;
    const deltaResult = this.appendDeltaToMessage(existingIdx, item, update.content, "session_message", emitEvents);
    events.push(...deltaResult.events);
    return { changed: true, events };
  }

  private createMessageItem(
    type: SegmentMessageType,
    messageId: string | null,
    content: ContentBlock[],
  ): MutableUserMessageItem | MutableAgentMessageItem | MutableAgentThoughtItem {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    const text = extractContentText(content);

    if (type === "user_message") {
      return {
        type: "user_message",
        seq,
        turn: this.currentTurn,
        messageId,
        content,
        text,
        optimistic: false,
      };
    }
    return {
      type,
      seq,
      turn: this.currentTurn,
      messageId,
      content,
      text,
    };
  }

  private appendDeltaToMessage(
    idx: number,
    item: {
      readonly seq: number;
      readonly turn: number;
      content: ContentBlock[];
      text: string;
    },
    block: ContentBlock,
    itemType: TimelineDeltaItemType,
    emitEvents: boolean,
  ): TimelineApplyResult {
    const textDelta = appendContentBlock(item.content, block);
    if (textDelta !== null) {
      item.text += textDelta;
    }
    this.markDirty(idx);

    return {
      changed: true,
      events: emitEvents
        ? [
            {
              type: "timeline-delta",
              seq: item.seq,
              turn: item.turn,
              itemType,
              block,
              textDelta,
              revision: this.revision,
            },
          ]
        : [],
    };
  }

  private confirmPendingUser(events: TimelineEvent[], emitEvents: boolean): boolean {
    if (!this.pendingUser) {
      return false;
    }
    const idx = this.indexBySeq.get(this.pendingUser.seq);
    this.pendingUser = null;
    if (idx === undefined) {
      return false;
    }

    const item = this.items[idx];
    if (item && item.type === "user_message" && item.optimistic) {
      item.optimistic = false;
      this.markDirty(idx);
      if (emitEvents) {
        events.push({
          type: "timeline-update",
          item: this.getOrBuildItemSnapshot(idx),
          revision: this.revision,
        });
      }
      return true;
    }
    return false;
  }

  private pushItem(item: MutableTimelineItem): number {
    const idx = this.items.length;
    this.items.push(item);
    this.frozenItems.push(null);
    this.indexBySeq.set(item.seq, idx);
    const key = protocolKeyOf(item);
    if (key !== null) {
      this.indexByKey.set(key, idx);
    }
    return idx;
  }

  private removeAt(idx: number): MutableTimelineItem {
    const [removed] = this.items.splice(idx, 1);
    this.frozenItems.splice(idx, 1);

    const removedItem = removed!;
    this.indexBySeq.delete(removedItem.seq);
    const removedKey = protocolKeyOf(removedItem);
    if (removedKey !== null && this.indexByKey.get(removedKey) === idx) {
      this.indexByKey.delete(removedKey);
    }
    if (this.activeSegment?.seq === removedItem.seq) {
      this.activeSegment = null;
    }
    if (this.pendingUser?.seq === removedItem.seq) {
      this.pendingUser = null;
    }

    for (let i = idx; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      this.indexBySeq.set(item.seq, i);
      const key = protocolKeyOf(item);
      if (key !== null) {
        this.indexByKey.set(key, i);
      }
    }

    return removedItem;
  }

  private markDirty(idx: number): void {
    this.frozenItems[idx] = null;
    this.touch();
  }

  private touch(): void {
    this.revision += 1;
    this.snapshotCache = null;
  }

  private getOrBuildItemSnapshot(idx: number): TimelineItem {
    const cached = this.frozenItems[idx];
    if (cached !== null && cached !== undefined) {
      return cached;
    }
    const built = snapshotItem(this.items[idx]!);
    this.frozenItems[idx] = built;
    return built;
  }
}
