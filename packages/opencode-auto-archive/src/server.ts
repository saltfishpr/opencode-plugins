import type { Plugin } from "@opencode/plugin";

import { archiveCandidates, collectIdleCandidates, DAY_MS } from "./archive.js";
import {
  DEFAULT_IDLE_DAYS,
  IDLE_DAYS_PRESETS,
  MAX_IDLE_DAYS,
  MIN_IDLE_DAYS,
  parseStoredSettings,
  SETTINGS_KEY,
  settingsFromOptions,
  type Settings,
} from "./config.js";
import { logError, logWarn } from "./log.js";
import type { MutationResult, Preview, RunResult, RunSummary, SettingsView } from "./rpc.js";

const FIRST_SCAN_DELAY_MS = 30_000;
const SCAN_INTERVAL_MS = 60 * 60 * 1000;

type LastRun = {
  readonly at: number;
  readonly scanned: number;
  readonly archived: number;
  readonly failed: number;
  readonly error?: "aborted" | "failed";
};

/** One scheduler and one settings snapshot shared by every location of a server. */
export class AutoArchiveServer {
  private current?: Settings;
  private queue: Promise<void> = Promise.resolve();
  private readonly locations = new Set<Plugin.Context>();
  private timer?: ReturnType<typeof setTimeout>;
  private nextRunAt?: number;
  private scan?: { readonly controller: AbortController; readonly promise: Promise<void> };
  private lastRun?: LastRun;
  private activeRuns = 0;

  /** Registers a location; the first one loads settings and starts the scheduler. */
  async acquire(ctx: Plugin.Context): Promise<void> {
    await this.enqueue(async () => {
      if (this.locations.size === 0) {
        try {
          await this.load(ctx);
        } catch (error) {
          // The RPC stays registered so the settings page can report and retry a failed read.
          logError("could not read settings", error);
        }
        this.schedule(FIRST_SCAN_DELAY_MS);
      }
      this.locations.add(ctx);
    });
  }

  /** Unregisters a location; the last one stops the scheduler and aborts its scan. */
  async release(ctx: Plugin.Context): Promise<void> {
    await this.enqueue(async () => {
      this.locations.delete(ctx);
      if (this.locations.size !== 0) return;
      this.stopScheduler();
      this.scan?.controller.abort();
      this.scan = undefined;
      this.current = undefined;
      this.lastRun = undefined;
    });
  }

  async settings(ctx: Plugin.Context): Promise<SettingsView> {
    const current = await this.ensureSettings(ctx);
    return {
      revision: current.revision,
      enabled: current.enabled,
      idleDays: current.idleDays,
      defaultIdleDays: DEFAULT_IDLE_DAYS,
      presets: [...IDLE_DAYS_PRESETS],
      minIdleDays: MIN_IDLE_DAYS,
      maxIdleDays: MAX_IDLE_DAYS,
      status: this.runSummary(current),
    };
  }

  updateSettings(
    ctx: Plugin.Context,
    revision: number,
    enabled: boolean | undefined,
    idleDays: number | undefined,
  ): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const current = await this.load(ctx);
        if (revision !== current.revision) return { status: "conflict" };
        const next: Settings = {
          revision: revision + 1,
          enabled: enabled ?? current.enabled,
          idleDays: idleDays ?? current.idleDays,
        };
        if (next.enabled === current.enabled && next.idleDays === current.idleDays) return { status: "ok" };
        await ctx.storage.set(SETTINGS_KEY, next);
        this.current = next;
        return { status: "ok" };
      } catch (error) {
        logError("could not save settings", error);
        return { status: "saveFailed" };
      }
    });
  }

  /**
   * Counts the sessions an archive run would touch without archiving anything.
   * The scan is recorded as the last run, so the status reflects a manual check
   * even when it finds nothing to archive.
   */
  async preview(ctx: Plugin.Context, signal: AbortSignal): Promise<Preview> {
    const current = await this.ensureSettings(ctx);
    const { scanned, candidates } = await collectIdleCandidates(ctx.session, current.idleDays * DAY_MS, signal);
    this.lastRun = { at: Date.now(), scanned, archived: 0, failed: 0 };
    const oldestAt = candidates.reduce<number | undefined>(
      (oldest, candidate) =>
        oldest === undefined || candidate.lastActivityAt < oldest ? candidate.lastActivityAt : oldest,
      undefined,
    );
    return omitUndefined({ count: candidates.length, oldestAt });
  }

  /** Archives matching sessions now, also while automatic archiving is off. */
  async runNow(ctx: Plugin.Context, signal: AbortSignal): Promise<RunResult> {
    // Let an in-flight automatic scan finish first, so two scans do not interleave.
    await this.scan?.promise;
    const current = await this.ensureSettings(ctx);
    return this.execute(ctx, current, signal);
  }

  private async ensureSettings(ctx: Plugin.Context): Promise<Settings> {
    if (this.current !== undefined) return this.current;
    return this.enqueue(() => this.load(ctx));
  }

  private async load(ctx: Plugin.Context): Promise<Settings> {
    if (this.current === undefined) {
      const stored = await ctx.storage.get(SETTINGS_KEY);
      this.current = stored === undefined ? settingsFromOptions(ctx.options) : parseStoredSettings(stored);
    }
    return this.current;
  }

  /** Serializes work that must not interleave with a settings write. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private runSummary(settings: Settings): RunSummary {
    const last = this.lastRun;
    return omitUndefined({
      scanning: this.activeRuns > 0,
      lastRunAt: last?.at,
      nextRunAt: settings.enabled ? this.nextRunAt : undefined,
      scanned: last?.scanned,
      archived: last?.archived,
      failed: last?.failed,
      error: last?.error,
    });
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.nextRunAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().finally(() => {
        if (this.locations.size > 0) this.schedule(SCAN_INTERVAL_MS);
      });
    }, delay);
  }

  private stopScheduler(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.nextRunAt = undefined;
  }

  private async tick(): Promise<void> {
    const ctx = this.locations.values().next().value;
    if (ctx === undefined) return;
    try {
      const current = await this.ensureSettings(ctx);
      if (!current.enabled) return;
      await this.scanAutomatically(ctx, current);
    } catch (error) {
      logWarn(`automatic scan skipped: ${describe(error)}`);
    }
  }

  private async scanAutomatically(ctx: Plugin.Context, settings: Settings): Promise<void> {
    if (this.scan !== undefined) return;
    const controller = new AbortController();
    const promise = this.execute(ctx, settings, controller.signal)
      .then(
        () => {},
        (error: unknown) => {
          if (!controller.signal.aborted) logWarn(`automatic scan failed: ${describe(error)}`);
        },
      )
      .finally(() => {
        if (this.scan?.controller === controller) this.scan = undefined;
      });
    this.scan = { controller, promise };
    await promise;
  }

  private async execute(ctx: Plugin.Context, settings: Settings, signal: AbortSignal): Promise<RunResult> {
    this.activeRuns += 1;
    try {
      const { scanned, candidates } = await collectIdleCandidates(ctx.session, settings.idleDays * DAY_MS, signal);
      const { archived, failed } = await archiveCandidates(ctx.session, candidates, signal);
      if (failed > 0) logWarn(`could not archive ${failed} of ${candidates.length} sessions`);
      this.lastRun = { at: Date.now(), scanned, archived, failed };
      return { archived, scanned, failed };
    } catch (error) {
      if (!signal.aborted) {
        logError("session scan failed", error);
        this.lastRun = { at: Date.now(), scanned: 0, archived: 0, failed: 0, error: "failed" };
      }
      throw error;
    } finally {
      this.activeRuns -= 1;
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Drops `undefined` fields. RPC responses are encoded as JSON, where an absent
 * optional field and a field set to `undefined` are not the same thing: the
 * latter fails the whole response.
 */
function omitUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}
