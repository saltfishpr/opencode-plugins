import type { ContentBlockDto } from "../src/rpc";

// Desktop caps custom diffs at 64 documents / 512 KiB per file, and images at 128 slots per window.
const MAX_DIFFS = 32;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_LINE_MATCHES = 64_000;
const MAX_IMAGES = 64;
const MAX_DATA_URL_BYTES = 16 * 1024 * 1024;

export interface DiffResult {
  readonly doc: DiffDocument | null;
  readonly totals: DiffTotals | null;
}

export type ImageBlock = Extract<ContentBlockDto, { type: "image" }>;

export interface TimelineResources {
  getDiff(seq: number, key: string, source: object, file: CustomDiffFile, expanded: boolean): DiffResult;
  releaseDiff(key: string): void;
  releaseDiffsForSeq(seq: number): void;
  diffVersions(): string;
  diffVersionForSeq(seq: number): string;
  getOrLoadImage(seq: number, key: string, block: ImageBlock): ImageId | null;
  imageStateForSeq(seq: number): string;
  allImageState(): string;
  isAudioPlaying(key: string): boolean;
  toggleAudio(seq: number, key: string, base64Data: string, mimeType: string): void;
  stopAudio(): void;
  clear(): void;
  dispose(): void;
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

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

/** Pure-JS base64 decoder safe in the Psychoscript VM without Node or DOM globals. */
function decodeBase64(input: string): Uint8Array {
  const cleaned = input.replace(/[\r\n\s]+/g, "");
  const len = cleaned.length;
  if (len === 0) return new Uint8Array(0);

  let padding = 0;
  if (cleaned.charCodeAt(len - 1) === 61) padding += 1;
  if (len > 1 && cleaned.charCodeAt(len - 2) === 61) padding += 1;

  const outLen = Math.max(0, Math.floor((len * 3) / 4) - padding);
  const bytes = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = i + 1 < len ? cleaned.charCodeAt(i + 1) : 61;
    const c2 = i + 2 < len ? cleaned.charCodeAt(i + 2) : 61;
    const c3 = i + 3 < len ? cleaned.charCodeAt(i + 3) : 61;

    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? 0) : 0;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? 0) : 0;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? (BASE64_LOOKUP[c2] ?? 0) : 0;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? (BASE64_LOOKUP[c3] ?? 0) : 0;

    const triple = (Math.max(0, v0) << 18) | (Math.max(0, v1) << 12) | (Math.max(0, v2) << 6) | Math.max(0, v3);
    if (outIdx < outLen) bytes[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) bytes[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) bytes[outIdx++] = triple & 0xff;
  }

  return bytes;
}

/**
 * Manages host-native diff documents, decoded images, and audio playback bound to the single active timeline.
 * `clear()` releases every native handle on task switch or panel close.
 */
export function createTimelineResources(ctx: WindowContext, onItemChange: (seq: number) => void): TimelineResources {
  const Diff = ctx.GetService("Diff");
  const Images = ctx.GetService("Images");
  const Audio = ctx.GetService("Audio");
  const Toast = ctx.GetService("Toast");
  const I18n = ctx.GetService("I18n");

  // Diff state
  const totalsCache = new WeakMap<object, DiffTotals | null>();
  const rejectedDiffs = new WeakSet<object>();
  const diffs = new Map<string, { seq: number; source: object; path: string; doc: DiffDocument; generation: number }>();
  let nextDiffGen = 0;

  function releaseDiff(key: string): void {
    const entry = diffs.get(key);
    if (entry === undefined) return;
    diffs.delete(key);
    entry.doc.Close();
  }

  function releaseDiffsForSeq(seq: number): void {
    for (const [key, entry] of diffs) {
      if (entry.seq === seq) releaseDiff(key);
    }
  }

  function formatDiffEntries(entries: Array<readonly [string, { doc: DiffDocument; generation: number }]>): string {
    if (entries.length === 0) return "";
    if (entries.length === 1) {
      const [key, entry] = entries[0]!;
      return `${key}=${entry.generation}:${entry.doc.Version()}`;
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return entries.map(([key, entry]) => `${key}=${entry.generation}:${entry.doc.Version()}`).join("|");
  }

  function diffVersions(): string {
    if (diffs.size === 0) return "";
    return formatDiffEntries([...diffs.entries()]);
  }

  function diffVersionForSeq(seq: number): string {
    if (diffs.size === 0) return "";
    const entries: Array<readonly [string, { doc: DiffDocument; generation: number }]> = [];
    for (const [key, entry] of diffs) {
      if (entry.seq === seq) entries.push([key, entry]);
    }
    return formatDiffEntries(entries);
  }

  function getDiff(seq: number, key: string, source: object, file: CustomDiffFile, expanded: boolean): DiffResult {
    if (task.signal.aborted) return { doc: null, totals: null };

    let totals: DiffTotals | null;
    if (totalsCache.has(source)) {
      totals = totalsCache.get(source)!;
    } else {
      totals = lineTotals(file.before, file.after);
      totalsCache.set(source, totals);
    }

    const existing = diffs.get(key);
    if (existing !== undefined) {
      if (expanded && existing.source === source && existing.path === file.path && existing.doc.Version() > 0) {
        return { doc: existing.doc, totals };
      }
      releaseDiff(key);
    }

    // Skip obviously oversized input before crossing the bridge; FromFiles checks exact UTF-8 bytes and line caps.
    if (
      !expanded ||
      rejectedDiffs.has(source) ||
      file.path.length + (file.before?.length ?? 0) + (file.after?.length ?? 0) > MAX_DIFF_BYTES ||
      diffs.size >= MAX_DIFFS
    ) {
      return { doc: null, totals };
    }

    let doc: DiffDocument;
    try {
      doc = Diff.FromFiles([file]);
    } catch {
      rejectedDiffs.add(source);
      return { doc: null, totals };
    }
    // Subscribe the current render to `Dep::CustomDiff(id)` so the host re-renders once diff parsing finishes.
    doc.Version();
    diffs.set(key, { seq, source, path: file.path, doc, generation: ++nextDiffGen });
    return { doc, totals };
  }

  // Image state
  const imageSources = new WeakMap<ImageBlock, { failed: boolean }>();
  const images = new Map<string, { seq: number; source: { failed: boolean }; id: ImageId }>();
  const references = new Map<ImageId, number>();
  const bySeq = new Map<number, Map<ImageId, number>>();

  function isImageUsable(id: ImageId, source: { failed: boolean }): boolean {
    const state = Images.State(id);
    if (state.status !== "failed") return true;
    // Host eviction is retryable; decode failures stay with the source block.
    source.failed = state.error !== "no such image";
    return false;
  }

  function releaseImage(key: string): void {
    const entry = images.get(key);
    if (entry === undefined) return;
    images.delete(key);

    const seqIds = bySeq.get(entry.seq);
    if (seqIds !== undefined) {
      const next = (seqIds.get(entry.id) ?? 0) - 1;
      if (next > 0) seqIds.set(entry.id, next);
      else {
        seqIds.delete(entry.id);
        if (seqIds.size === 0) bySeq.delete(entry.seq);
      }
    }

    const count = (references.get(entry.id) ?? 1) - 1;
    if (count > 0) references.set(entry.id, count);
    else {
      references.delete(entry.id);
      Images.Release(entry.id);
    }
  }

  function getOrLoadImage(seq: number, key: string, block: ImageBlock): ImageId | null {
    if (task.signal.aborted) return null;
    const existing = images.get(key);
    if (existing === undefined && images.size >= MAX_IMAGES) return null;

    let source = imageSources.get(block);
    if (source === undefined) {
      source = { failed: false };
      imageSources.set(block, source);
    }

    if (
      existing !== undefined &&
      existing.seq === seq &&
      existing.source === source &&
      isImageUsable(existing.id, source)
    ) {
      return existing.id;
    }

    const prefix = `data:${block.mimeType};base64,`;
    if (source.failed || prefix.length + block.data.length > MAX_DATA_URL_BYTES) {
      releaseImage(key);
      return null;
    }

    const id = Images.Load(prefix + block.data, { maxSize: 1024 });
    // Load deduplicates by content; acquire the new reference before releasing the previous block.
    references.set(id, (references.get(id) ?? 0) + 1);
    releaseImage(key);
    images.set(key, { seq, source, id });
    let seqIds = bySeq.get(seq);
    if (seqIds === undefined) {
      seqIds = new Map();
      bySeq.set(seq, seqIds);
    }
    seqIds.set(id, (seqIds.get(id) ?? 0) + 1);

    if (!isImageUsable(id, source)) {
      releaseImage(key);
      return null;
    }
    return id;
  }

  function formatImageStates(ids: Iterable<ImageId>): string {
    let out = "";
    for (const id of ids) {
      const state = Images.State(id);
      out += `${id}:${state.status}:${state.width ?? 0}x${state.height ?? 0};`;
    }
    return out;
  }

  function imageStateForSeq(seq: number): string {
    const seqIds = bySeq.get(seq);
    return seqIds === undefined ? "" : formatImageStates(seqIds.keys());
  }

  function allImageState(): string {
    return references.size === 0 ? "" : formatImageStates(references.keys());
  }

  // Audio state
  let playingAudio: { readonly seq: number; readonly key: string } | null = null;
  let audioPlaySeq = 0;

  function stopAudio(): void {
    audioPlaySeq += 1;
    Audio.Stop();
    if (playingAudio !== null) {
      const prevSeq = playingAudio.seq;
      playingAudio = null;
      if (!task.signal.aborted) onItemChange(prevSeq);
    }
  }

  function toggleAudio(seq: number, key: string, base64Data: string, mimeType: string): void {
    if (task.signal.aborted) return;
    if (playingAudio?.key === key) {
      stopAudio();
      return;
    }
    const prevSeq = playingAudio?.seq;
    const playId = ++audioPlaySeq;
    Audio.Stop();
    playingAudio = { seq, key };
    if (prevSeq !== undefined && prevSeq !== seq) onItemChange(prevSeq);
    onItemChange(seq);

    task.spawn(async () => {
      if (audioPlaySeq !== playId || task.signal.aborted) return;
      try {
        const bytes = decodeBase64(base64Data);
        const ok = await Audio.PlayBytesAsync(bytes, mimeType);
        if (!ok && audioPlaySeq === playId && !task.signal.aborted) {
          Toast.Error(I18n.T("timeline.audio.failed"));
        }
      } catch {
        if (audioPlaySeq === playId && !task.signal.aborted) {
          Toast.Error(I18n.T("timeline.audio.failed"));
        }
      } finally {
        if (audioPlaySeq === playId && !task.signal.aborted) {
          playingAudio = null;
          onItemChange(seq);
        }
      }
    });
  }

  function clear(): void {
    for (const key of [...diffs.keys()]) releaseDiff(key);
    for (const key of [...images.keys()]) releaseImage(key);
    audioPlaySeq += 1;
    playingAudio = null;
    Audio.Stop();
  }

  return {
    getDiff,
    releaseDiff,
    releaseDiffsForSeq,
    diffVersions,
    diffVersionForSeq,
    getOrLoadImage,
    imageStateForSeq,
    allImageState,
    isAudioPlaying: (key) => playingAudio?.key === key,
    toggleAudio,
    stopAudio,
    clear,
    dispose: clear,
  };
}
