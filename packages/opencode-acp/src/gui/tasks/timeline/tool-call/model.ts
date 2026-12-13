import { diffLines } from "diff";

import type { ContentBlockDto, TimelineToolCallItemDto, ToolCallLocationDto } from "../../../../rpc.js";

export type ToolKind =
  "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

const TOOL_KINDS = new Set<string>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

function normalizeKind(value: string | null): ToolKind {
  return value !== null && TOOL_KINDS.has(value) ? (value as ToolKind) : "other";
}

function splitPath(path: string): { directory: string; name: string } {
  const index = path.lastIndexOf("/");
  if (index < 0) return { directory: "", name: path };
  return { directory: path.slice(0, index + 1), name: path.slice(index + 1) };
}

function pathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function displayPath(path: string, root: string): string {
  const normalizedPath = path.replace(/\\/g, "/");
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedRoot.length === 0) return normalizedPath;
  if (normalizedPath === normalizedRoot) return "/";
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) return normalizedPath.slice(normalizedRoot.length + 1);
  return normalizedPath;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function extractErrorMessage(item: TimelineToolCallItemDto): string | undefined {
  if (item.status !== "failed") return undefined;

  const trim = (value: string) => value.replace(/^Error:\s*/, "").trim();
  if (typeof item.rawOutput === "string") {
    const message = trim(item.rawOutput);
    if (message.length > 0) return message;
  }

  const record = readRecord(item.rawOutput);
  if (record === undefined) return undefined;
  for (const key of ["error", "message", "stderr"]) {
    const value = record[key];
    if (typeof value === "string") {
      const message = trim(value);
      if (message.length > 0) return message;
    }
  }
  return undefined;
}

interface LocationGroup {
  readonly path: string;
  readonly lines: readonly number[];
}

function groupLocations(locations: readonly ToolCallLocationDto[]): LocationGroup[] {
  const groups = new Map<string, { path: string; lines: number[] }>();
  for (const location of locations) {
    if (location.path.length === 0) continue;

    const key = pathKey(location.path);
    let group = groups.get(key);
    if (group === undefined) {
      group = { path: location.path, lines: [] };
      groups.set(key, group);
    }
    if (location.line != null && !group.lines.includes(location.line)) {
      group.lines.push(location.line);
    }
  }
  for (const group of groups.values()) group.lines.sort((left, right) => left - right);
  return [...groups.values()];
}

export interface Target {
  readonly path: string;
  readonly display: string;
  readonly directory: string;
  readonly name: string;
  readonly lines: readonly number[];
}

interface MutableTarget {
  readonly path: string;
  readonly lines: number[];
}

/** Files this call touches: diff paths first, then location-only paths, each with its reported lines. */
function buildTargets(item: TimelineToolCallItemDto, root: string): Target[] {
  const order: MutableTarget[] = [];
  const byKey = new Map<string, MutableTarget>();

  function ensure(path: string): MutableTarget {
    const key = pathKey(path);
    const existing = byKey.get(key);
    if (existing !== undefined) return existing;

    const target = { path, lines: [] };
    byKey.set(key, target);
    order.push(target);
    return target;
  }

  for (const entry of item.content) {
    if (entry.type === "diff" && entry.path.length > 0) ensure(entry.path);
  }
  for (const group of groupLocations(item.locations)) {
    const target = ensure(group.path);
    for (const line of group.lines) {
      if (!target.lines.includes(line)) target.lines.push(line);
    }
  }

  return order.map((target) => {
    const display = displayPath(target.path, root);
    const split = splitPath(display);
    return {
      path: target.path,
      display,
      directory: split.directory,
      name: split.name,
      lines: [...target.lines].sort((left, right) => left - right),
    };
  });
}

export interface DiffRow {
  readonly kind: "add" | "delete" | "context" | "skip";
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly text?: string;
  readonly skipped?: number;
}

export interface DiffView {
  readonly rows: readonly DiffRow[];
  readonly additions: number;
  readonly deletions: number;
}

function splitDiffLines(value: string): string[] {
  if (value.length === 0) return [];
  const lines = value.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Keeps one unchanged line around each change, as the official patch view does. */
function collapseDiffContext(rows: readonly DiffRow[], context: number): DiffRow[] {
  const keep = rows.map(() => false);
  for (let index = 0; index < rows.length; index++) {
    if (rows[index]?.kind === "context") continue;
    const start = Math.max(0, index - context);
    const end = Math.min(rows.length - 1, index + context);
    for (let cursor = start; cursor <= end; cursor++) keep[cursor] = true;
  }

  const result: DiffRow[] = [];
  let skipped = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row === undefined) continue;
    if (keep[index]) {
      if (skipped > 0) {
        result.push({ kind: "skip", skipped });
        skipped = 0;
      }
      result.push(row);
      continue;
    }
    skipped += 1;
  }
  if (skipped > 0) result.push({ kind: "skip", skipped });
  return result;
}

function buildDiffView(oldText: string, newText: string, context = 1): DiffView {
  const before = oldText.replace(/\r\n?/g, "\n");
  const after = newText.replace(/\r\n?/g, "\n");
  const chunks = diffLines(before, after);
  const rows: DiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let additions = 0;
  let deletions = 0;

  for (const chunk of chunks) {
    const lines = splitDiffLines(chunk.value);
    if (chunk.removed) {
      deletions += lines.length;
      for (const text of lines) rows.push({ kind: "delete", oldLine: oldLine++, text });
      continue;
    }
    if (chunk.added) {
      additions += lines.length;
      for (const text of lines) rows.push({ kind: "add", newLine: newLine++, text });
      continue;
    }
    for (const text of lines) rows.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, text });
  }

  if (additions === 0 && deletions === 0) return { rows: [], additions, deletions };
  return { rows: collapseDiffContext(rows, context), additions, deletions };
}

export type ToolCallBlock =
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "diff"; readonly target: Target; readonly view: DiffView }
  | { readonly type: "content"; readonly block: ContentBlockDto }
  | { readonly type: "terminal"; readonly terminalId: string }
  | { readonly type: "session"; readonly sessionId: string }
  | { readonly type: "files"; readonly targets: readonly Target[] };

export interface ToolCallView {
  readonly kind: ToolKind;
  readonly targets: readonly Target[];
  readonly blocks: readonly ToolCallBlock[];
}

/**
 * The protocol fields decide the whole body: content in order, locations folded into the header targets and matching
 * diff rows. Locations only become file rows when the tool produced no other body and shows more than one target.
 */
export function buildToolCallView(item: TimelineToolCallItemDto, root: string): ToolCallView {
  const targets = buildTargets(item, root);
  const targetsByKey = new Map(targets.map((target) => [pathKey(target.path), target]));
  const blocks: ToolCallBlock[] = [];
  const terminals = new Set<string>();
  const sessions = new Set<string>();

  for (const entry of item.content) {
    switch (entry.type) {
      case "diff": {
        const view = buildDiffView(entry.oldText ?? "", entry.newText);
        if (view.rows.length === 0) continue;

        const target = targetsByKey.get(pathKey(entry.path));
        if (target === undefined) continue;
        blocks.push({ type: "diff", target, view });
        break;
      }
      case "content": {
        if (entry.content.type === "text" && entry.content.text.trim().length === 0) continue;
        blocks.push({ type: "content", block: entry.content });
        break;
      }
      case "terminal": {
        if (terminals.has(entry.terminalId)) break;
        terminals.add(entry.terminalId);
        blocks.push({ type: "terminal", terminalId: entry.terminalId });
        break;
      }
      case "session": {
        if (sessions.has(entry.sessionId)) break;
        sessions.add(entry.sessionId);
        blocks.push({ type: "session", sessionId: entry.sessionId });
        break;
      }
    }
  }

  if (blocks.length === 0 && targets.length > 1) {
    blocks.push({ type: "files", targets });
  }

  const message = extractErrorMessage(item);
  if (message !== undefined) {
    blocks.unshift({ type: "error", message });
  }

  return { kind: normalizeKind(item.kind), targets, blocks };
}
