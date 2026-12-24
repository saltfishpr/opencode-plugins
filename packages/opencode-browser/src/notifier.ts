import type { Plugin } from "@opencode/plugin";

import type { BrowserStore, StorageContext, StoredTabRecord } from "./store.js";

/** Instruction entry key stored on ancestor sessions (matches `/^[a-z0-9][a-z0-9._-]*$/u`). */
export const SUBAGENT_TABS_INSTRUCTION_KEY = "opencode-browser.subagent-tabs";

const MAX_URL_CHARS = 512;
const MAX_TITLE_CHARS = 120;
const MAX_OWNER_LABEL_CHARS = 120;
// Well below OpenCode's 256 KiB instruction_entry limit.
const MAX_NOTIFICATION_BYTES = 64 * 1024;

const NOTIFICATION_HEADER =
  "Subagent browser tabs currently open in this session tree (informational only; each subagent operates its own tabs independently—do not take over or drive these tabs unless the user asks):";

export type NotifierContext = StorageContext & {
  readonly session: Pick<Plugin.Context["session"], "instructions">;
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

export function formatSubagentTabsSnapshot(tabs: readonly StoredTabRecord[]): string {
  const sorted = [...tabs].sort((a, b) => a.openedAt - b.openedAt || a.tabID.localeCompare(b.tabID));
  const lines: string[] = [NOTIFICATION_HEADER, ""];
  let currentBytes = Buffer.byteLength(lines.join("\n"), "utf8");

  for (let index = 0; index < sorted.length; index += 1) {
    const tab = sorted[index]!;
    const label = sanitizeSingleLine(tab.ownerLabel, MAX_OWNER_LABEL_CHARS);
    const url = sanitizeSingleLine(tab.url || "about:blank", MAX_URL_CHARS);
    const title = sanitizeSingleLine(tab.title, MAX_TITLE_CHARS);
    const opened = formatOpenedTime(tab.openedAt);
    const line = `- [${tab.kind}] ${label} -> ${tab.tabID} | ${url} | ${JSON.stringify(title)} (opened ${opened})`;
    const addedBytes = Buffer.byteLength(`\n${line}`, "utf8");
    const remaining = sorted.length - index;
    const overflowReserve = 64;
    if (currentBytes + addedBytes + overflowReserve > MAX_NOTIFICATION_BYTES) {
      lines.push(`- ... and ${remaining} more subagent tab(s).`);
      break;
    }
    lines.push(line);
    currentBytes += addedBytes;
  }

  return lines.join("\n");
}

export class BrowserNotifier {
  private readonly queues = new Map<string, Promise<void>>();

  private enqueue(sessionID: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionID) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(task)
      .catch(() => {})
      .finally(() => {
        if (this.queues.get(sessionID) === next) {
          this.queues.delete(sessionID);
        }
      });
    this.queues.set(sessionID, next);
    return next;
  }

  async syncAncestorNotifications(
    ctx: NotifierContext,
    store: BrowserStore,
    rootSessionID: string,
    affectedAncestorSessionIds: readonly string[],
  ): Promise<void> {
    const uniqueAncestors = Array.from(new Set(affectedAncestorSessionIds.filter((id) => id.length > 0)));
    if (uniqueAncestors.length === 0) return;

    await Promise.all(
      uniqueAncestors.map((ancestorSessionID) =>
        this.enqueue(ancestorSessionID, async () => {
          const allTabs = await store.listForRoot(ctx, rootSessionID);
          const descendantTabs = allTabs.filter((tab) => tab.ancestorSessionIds.includes(ancestorSessionID));
          if (descendantTabs.length === 0) {
            await ctx.session.instructions.entry.remove({
              sessionID: ancestorSessionID,
              key: SUBAGENT_TABS_INSTRUCTION_KEY,
            });
            return;
          }
          const value = formatSubagentTabsSnapshot(descendantTabs);
          await ctx.session.instructions.entry.put({
            sessionID: ancestorSessionID,
            key: SUBAGENT_TABS_INSTRUCTION_KEY,
            value,
          });
        }),
      ),
    );
  }

  async clearForkedNotification(ctx: NotifierContext, sessionID: string): Promise<void> {
    if (sessionID.length === 0) return;
    await this.enqueue(sessionID, async () => {
      await ctx.session.instructions.entry.remove({
        sessionID,
        key: SUBAGENT_TABS_INSTRUCTION_KEY,
      });
    });
  }
}

const defaultNotifier = new BrowserNotifier();

export function syncAncestorNotifications(
  ctx: NotifierContext,
  store: BrowserStore,
  rootSessionID: string,
  affectedAncestorSessionIds: readonly string[],
): Promise<void> {
  return defaultNotifier.syncAncestorNotifications(ctx, store, rootSessionID, affectedAncestorSessionIds);
}

export function clearForkedNotification(ctx: NotifierContext, sessionID: string): Promise<void> {
  return defaultNotifier.clearForkedNotification(ctx, sessionID);
}
