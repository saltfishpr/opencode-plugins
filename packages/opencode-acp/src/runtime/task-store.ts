import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

import { logWarn } from "../log.js";
import { isTaskActive, TaskStatusSchema, UsageSummarySchema, type TaskSummary } from "../rpc.js";

const TASK_KEY_PREFIX = "acp/task/";
const SCAN_PAGE_SIZE = 500;

const StoredTaskRecordSchema = z.object({
  id: z.string(),
  opencodeSessionId: z.string(),
  location: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  acpSessionId: z.string().nullable(),
  title: z.string(),
  model: z.string().nullable(),
  thinkingLevel: z.string().nullable(),
  status: TaskStatusSchema,
  error: z.string().nullable(),
  // Optional: records persisted before task usage was tracked must stay readable.
  usage: UsageSummarySchema.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().optional(),
});

export type StoredTaskRecord = z.infer<typeof StoredTaskRecordSchema>;

export interface SessionTaskListResult {
  readonly records: StoredTaskRecord[];
  readonly normalizedAny: boolean;
}

interface NormalizedTaskResult {
  readonly record: StoredTaskRecord;
  readonly normalized: boolean;
}

export function toTaskSummary(record: StoredTaskRecord, pendingPermissions = 0): TaskSummary {
  return {
    id: record.id,
    opencodeSessionId: record.opencodeSessionId,
    agentId: record.agentId,
    agentName: record.agentName,
    acpSessionId: record.acpSessionId,
    title: record.title,
    model: record.model,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    pendingPermissions: isTaskActive(record.status) ? pendingPermissions : 0,
    error: record.error,
    usage: record.usage ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt ?? record.createdAt,
  };
}

function sessionPrefix(opencodeSessionId: string): string {
  return `${TASK_KEY_PREFIX}${opencodeSessionId}/`;
}

function taskKey(opencodeSessionId: string, taskId: string): string {
  return `${sessionPrefix(opencodeSessionId)}${taskId}`;
}

/**
 * Persists lightweight task index metadata under `acp/task/<sessionId>/<taskId>`.
 * Timeline history and message content are never stored here.
 */
export class TaskStore {
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly isTaskActiveInProcess: (taskId: string) => boolean,
  ) {}

  async get(opencodeSessionId: string, taskId: string): Promise<StoredTaskRecord | undefined> {
    const raw = await this.ctx.storage.get(taskKey(opencodeSessionId, taskId));
    if (raw === undefined) return undefined;

    const parsed = StoredTaskRecordSchema.safeParse(raw);
    if (!parsed.success) {
      logWarn("acp", `ignoring malformed task index record for "${taskId}"`);
      return undefined;
    }

    const { record } = await this.normalizeZombieRecord(parsed.data);
    return record;
  }

  async listBySession(opencodeSessionId: string): Promise<StoredTaskRecord[]> {
    const { records } = await this.listBySessionWithMeta(opencodeSessionId);
    return records;
  }

  async listBySessionWithMeta(opencodeSessionId: string): Promise<SessionTaskListResult> {
    const prefix = sessionPrefix(opencodeSessionId);
    const records: StoredTaskRecord[] = [];
    let normalizedAny = false;
    let after: string | undefined;

    do {
      const page = await this.ctx.storage.scan({ prefix, after, limit: SCAN_PAGE_SIZE });
      for (const entry of page.entries) {
        const parsed = StoredTaskRecordSchema.safeParse(entry.value);
        if (!parsed.success) {
          logWarn("acp", `ignoring malformed task index record at "${entry.key}"`);
          continue;
        }
        const normalized = await this.normalizeZombieRecord(parsed.data);
        if (normalized.normalized) {
          normalizedAny = true;
        }
        records.push(normalized.record);
      }
      after = page.next;
    } while (after !== undefined);

    records.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return { records, normalizedAny };
  }

  put(record: StoredTaskRecord): Promise<void> {
    const key = taskKey(record.opencodeSessionId, record.id);
    return this.enqueueWrite(key, async () => {
      await this.ctx.storage.set(key, {
        id: record.id,
        opencodeSessionId: record.opencodeSessionId,
        location: record.location,
        agentId: record.agentId,
        agentName: record.agentName,
        acpSessionId: record.acpSessionId,
        title: record.title,
        model: record.model,
        thinkingLevel: record.thinkingLevel,
        status: record.status,
        error: record.error,
        ...(record.usage === undefined ? {} : { usage: record.usage }),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      });
    });
  }

  async deleteBySession(opencodeSessionId: string, onlyLocation?: string): Promise<string[]> {
    const prefix = sessionPrefix(opencodeSessionId);
    const keys: { key: string; taskId: string }[] = [];
    let after: string | undefined;

    do {
      const page = await this.ctx.storage.scan({ prefix, after, limit: SCAN_PAGE_SIZE });
      for (const entry of page.entries) {
        if (onlyLocation !== undefined) {
          const parsed = StoredTaskRecordSchema.safeParse(entry.value);
          if (parsed.success && parsed.data.location !== onlyLocation) {
            continue;
          }
        }
        const taskId = entry.key.slice(prefix.length);
        keys.push({ key: entry.key, taskId });
      }
      after = page.next;
    } while (after !== undefined);

    await Promise.allSettled(keys.map(({ key }) => this.enqueueWrite(key, () => this.ctx.storage.remove(key))));
    return keys.map(({ taskId }) => taskId);
  }

  private async normalizeZombieRecord(record: StoredTaskRecord): Promise<NormalizedTaskResult> {
    if (!isTaskActive(record.status) || this.isTaskActiveInProcess(record.id)) {
      return { record, normalized: false };
    }
    const normalized: StoredTaskRecord = {
      ...record,
      status: "cancelled",
      updatedAt: Date.now(),
    };
    await this.put(normalized).catch((error: unknown) => {
      logWarn("acp", `could not persist normalized status for task "${record.id}": ${error}`);
    });
    return { record: normalized, normalized: true };
  }

  private enqueueWrite(key: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.writeQueues.get(key) ?? Promise.resolve();
    const pending = previous.then(operation);
    const settled = pending.then(
      () => {},
      () => {},
    );
    this.writeQueues.set(key, settled);
    void settled.finally(() => {
      if (this.writeQueues.get(key) === settled) {
        this.writeQueues.delete(key);
      }
    });
    return pending;
  }
}
