import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";

import type { StoredTabRecord } from "./store.js";

/** Legacy instruction entry key stored by previous versions; only removed now. */
export const LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY = "opencode-browser.subagent-tabs";

const MAX_URL_CHARS = 512;
const MAX_TITLE_CHARS = 120;
const MAX_OWNER_LABEL_CHARS = 120;

const NOTIFICATION_SOURCE = "opencode-browser";
const NOTIFICATION_TYPE = "subagent-tab-opened";

const NOTIFICATION_HEADER =
  "A subagent created a new browser tab in this session tree (informational only for the main agent; do not take over or drive subagent tabs unless the user asks):";

export type NotifierContext = {
  readonly session: Pick<Plugin.Context["session"], "instructions">;
};

export interface StepMessage {
  text: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

type PendingNotice = {
  readonly id: string;
  readonly text: string;
  readonly description: string;
  readonly metadata: Record<string, unknown>;
};

function sanitizeSingleLine(value: string, maxChars: number): string {
  const collapsed = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatOpenedTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${date.toISOString().slice(11, 19)}Z`;
}

export function subagentTabNotificationId(ancestorSessionID: string, tabID: string): string {
  const digest = createHash("sha256").update(`${ancestorSessionID}\u0000${tabID}`).digest("hex").slice(0, 32);
  return `msg_browser_subagent_tab_${digest}`;
}

function buildPendingNotice(tab: StoredTabRecord, ancestorSessionID: string): PendingNotice {
  const ownerLabel = sanitizeSingleLine(tab.ownerLabel || tab.ownerId, MAX_OWNER_LABEL_CHARS);
  const url = sanitizeSingleLine(tab.url || "about:blank", MAX_URL_CHARS);
  const title = sanitizeSingleLine(tab.title, MAX_TITLE_CHARS);
  const opened = formatOpenedTime(tab.openedAt);
  const id = subagentTabNotificationId(ancestorSessionID, tab.tabID);
  const text = [
    NOTIFICATION_HEADER,
    `- [${tab.kind}] ${ownerLabel} (${tab.ownerId}) -> ${tab.tabID} | ${url} | ${JSON.stringify(title)} (opened ${opened})`,
  ].join("\n");
  return {
    id,
    text,
    description: `Subagent opened browser tab ${tab.tabID}`,
    metadata: {
      source: NOTIFICATION_SOURCE,
      type: NOTIFICATION_TYPE,
      id,
      tabID: tab.tabID,
      ownerId: tab.ownerId,
      ownerLabel,
      ownerKind: tab.kind,
      ancestorSessionID,
      url,
      title,
      openedAt: tab.openedAt,
    },
  };
}

export class BrowserNotifier {
  private readonly pending = new Map<string, Map<string, PendingNotice>>();
  private readonly delivered = new Map<string, Set<string>>();
  private readonly legacyCleaned = new Set<string>();

  notifySubagentTabOpened(tab: StoredTabRecord): void {
    const ancestors = Array.from(new Set(tab.ancestorSessionIds.filter((id) => id.length > 0)));
    for (const ancestorSessionID of ancestors) {
      const notice = buildPendingNotice(tab, ancestorSessionID);
      if (this.delivered.get(ancestorSessionID)?.has(notice.id) === true) continue;
      let queue = this.pending.get(ancestorSessionID);
      if (queue === undefined) {
        queue = new Map();
        this.pending.set(ancestorSessionID, queue);
      }
      if (queue.has(notice.id)) continue;
      queue.set(notice.id, notice);
    }
  }

  appendStepMessages(sessionID: string, messages: StepMessage[]): void {
    const queue = this.pending.get(sessionID);
    if (queue === undefined || queue.size === 0) return;
    this.pending.delete(sessionID);
    let delivered = this.delivered.get(sessionID);
    if (delivered === undefined) {
      delivered = new Set();
      this.delivered.set(sessionID, delivered);
    }
    for (const notice of queue.values()) {
      delivered.add(notice.id);
      messages.push({ text: notice.text, description: notice.description, metadata: notice.metadata });
    }
  }

  async cleanupLegacyInstruction(ctx: NotifierContext, sessionID: string): Promise<void> {
    if (sessionID.length === 0 || this.legacyCleaned.has(sessionID)) return;
    this.legacyCleaned.add(sessionID);
    try {
      await ctx.session.instructions.entry.remove({
        sessionID,
        key: LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY,
      });
    } catch (error) {
      this.legacyCleaned.delete(sessionID);
      throw error;
    }
  }

  async clearSessionNotification(ctx: NotifierContext, sessionID: string): Promise<void> {
    if (sessionID.length === 0) return;
    this.pending.delete(sessionID);
    this.delivered.delete(sessionID);
    await this.cleanupLegacyInstruction(ctx, sessionID).catch(() => {});
  }
}
