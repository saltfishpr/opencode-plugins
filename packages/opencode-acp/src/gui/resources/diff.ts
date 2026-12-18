import type { TimelineToolCallItemDto } from "../types";

// Desktop caps custom diffs at 64 documents / 16 MiB, and each file at 512 KiB including its path.
const MAX_CACHED_DIFFS = 32;
const MAX_CACHED_TOTALS = 512;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINE_MATCHES = 64_000;

export function makeDiffCacheKey(taskScope: string, seq: number, blockIndex: number, path: string): string {
  return `${taskScope}\n${seq}\n${blockIndex}\n${path}`;
}

interface DiffResult {
  readonly doc: DiffDocument | null;
  readonly totals: DiffTotals | null;
}

export interface DiffCache {
  getDiff(
    scope: string,
    cacheKey: string,
    item: TimelineToolCallItemDto,
    file: CustomDiffFile,
    expanded: boolean,
  ): DiffResult;
  releaseDiff(cacheKey: string): void;
  releaseForItem(scope: string, seq: number): void;
  diffVersionsForScope(scope: string): string;
  diffVersionsForItem(scope: string, seq: number): string;
}

export interface DiffCacheController extends DiffCache {
  clearByScope(matchesScope: (scope: string) => boolean): void;
  dispose(): void;
}

interface DiffSource {
  rejectedPaths?: Map<string, string>;
}

interface Summary {
  readonly scope: string;
  readonly source: DiffSource;
  readonly path: string;
  readonly totals: DiffTotals | null;
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lineTotals(before = "", after = ""): DiffTotals | null {
  if (before === after) return { files: 1, added: 0, removed: 0 };
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a[start] === b[start]) start++;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  if (start === aEnd || start === bEnd) return { files: 1, added: bEnd - start, removed: aEnd - start };

  const positions = new Map<string, number[]>();
  for (let j = start; j < bEnd; j++) {
    const line = b[j]!;
    const matches = positions.get(line);
    if (matches === undefined) positions.set(line, [j]);
    else matches.push(j);
  }

  // Hunt–Szymanski: tails[k] is the earliest end in b of a common subsequence of length k + 1.
  // Visit matches backwards so two positions for the same line in a cannot extend each other.
  const tails: number[] = [];
  let remaining = MAX_LINE_MATCHES;
  for (let i = start; i < aEnd; i++) {
    const matches = positions.get(a[i]!);
    if (matches === undefined) continue;
    remaining -= matches.length;
    if (remaining < 0) return null;
    for (let j = matches.length - 1; j >= 0; j--) {
      const pos = matches[j]!;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid]! < pos) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = pos;
    }
  }
  return { files: 1, added: bEnd - start - tails.length, removed: aEnd - start - tails.length };
}

export function createDiffCache(ctx: WindowContext): DiffCacheController {
  const Diff = ctx.GetService("Diff");
  const sources = new WeakMap<TimelineToolCallItemDto, DiffSource>();
  const summaries = new Map<string, Summary>();
  const documents = new Map<string, { summary: Summary; doc: DiffDocument; generation: number }>();
  let nextGeneration = 0;

  function releaseDiff(cacheKey: string): void {
    const entry = documents.get(cacheKey);
    if (entry === undefined) return;
    documents.delete(cacheKey);
    entry.doc.Close();
  }

  function releaseForItem(scope: string, seq: number): void {
    const prefix = `${scope}\n${seq}\n`;
    for (const [key, entry] of documents) {
      if (entry.summary.scope === scope && key.startsWith(prefix)) releaseDiff(key);
    }
  }

  function getDiff(
    scope: string,
    cacheKey: string,
    item: TimelineToolCallItemDto,
    file: CustomDiffFile,
    expanded: boolean,
  ): DiffResult {
    if (task.signal.aborted) return { doc: null, totals: null };
    let source = sources.get(item);
    if (source === undefined) {
      source = {};
      sources.set(item, source);
    }

    const existing = documents.get(cacheKey);
    if (existing !== undefined) {
      if (
        expanded &&
        existing.summary.source === source &&
        existing.summary.path === file.path &&
        existing.doc.Version() > 0
      ) {
        documents.delete(cacheKey);
        documents.set(cacheKey, existing);
        return { doc: existing.doc, totals: existing.summary.totals };
      }
      releaseDiff(cacheKey);
    }

    let summary = summaries.get(cacheKey);
    summaries.delete(cacheKey);
    if (summary?.source !== source || summary.path !== file.path) {
      summary = { scope, source, path: file.path, totals: lineTotals(file.before, file.after) };
    }
    summaries.set(cacheKey, summary);
    if (summaries.size > MAX_CACHED_TOTALS) summaries.delete(summaries.keys().next().value!);
    const totals = summary.totals;

    // Skip obviously oversized input before crossing the bridge. FromFiles checks exact UTF-8 bytes and 10,000 lines per side.
    if (
      !expanded ||
      file.path.length + (file.before?.length ?? 0) + (file.after?.length ?? 0) > MAX_FILE_BYTES ||
      source.rejectedPaths?.get(cacheKey) === file.path
    ) {
      return { doc: null, totals };
    }

    let evictionKey: string | undefined;
    if (documents.size >= MAX_CACHED_DIFFS) {
      // Memoized rows in this scope can still be displaying their documents.
      for (const [key, entry] of documents) {
        if (entry.summary.scope !== scope) {
          evictionKey = key;
          break;
        }
      }
      if (evictionKey === undefined) return { doc: null, totals };
    }

    let doc: DiffDocument;
    try {
      doc = Diff.FromFiles([file]);
    } catch {
      (source.rejectedPaths ??= new Map()).set(cacheKey, file.path);
      return { doc: null, totals };
    }
    if (evictionKey !== undefined) releaseDiff(evictionKey);
    documents.set(cacheKey, { summary, doc, generation: ++nextGeneration });
    doc.Version();
    return { doc, totals };
  }

  function versions(scope: string, prefix: string): string {
    const parts: string[] = [];
    for (const [key, entry] of documents) {
      if (entry.summary.scope === scope && key.startsWith(prefix)) {
        parts.push(`${key}=${entry.generation}:${entry.doc.Version()}`);
      }
    }
    if (parts.length > 1) parts.sort();
    return parts.join(",");
  }

  function clearByScope(matchesScope: (scope: string) => boolean): void {
    for (const [key, entry] of documents) {
      if (matchesScope(entry.summary.scope)) releaseDiff(key);
    }
    for (const [key, summary] of summaries) {
      if (matchesScope(summary.scope)) summaries.delete(key);
    }
  }

  return {
    getDiff,
    releaseDiff,
    releaseForItem,
    diffVersionsForScope: (scope) => versions(scope, ""),
    diffVersionsForItem: (scope, seq) => versions(scope, `${scope}\n${seq}\n`),
    clearByScope,
    dispose: () => clearByScope(() => true),
  };
}
