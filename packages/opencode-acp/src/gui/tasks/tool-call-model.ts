import type { AcpState } from "../store/acp-state";
import { makeDiffExpandPrefix, makeToolExpandKey } from "../store/scope-keys";
import type { ContentBlockDto, TimelineToolCallItemDto, ToolCallLocationDto } from "../types";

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

export interface Target {
  readonly path: string;
  readonly display: string;
  readonly directory: string;
  readonly name: string;
  readonly lines: readonly number[];
}

export type ToolCallBlock =
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "diff"; readonly target: Target; readonly oldText: string; readonly newText: string }
  | { readonly type: "content"; readonly block: ContentBlockDto }
  | { readonly type: "terminal"; readonly terminalId: string }
  | { readonly type: "session"; readonly sessionId: string }
  | { readonly type: "files"; readonly targets: readonly Target[] };

export interface ToolCallView {
  readonly kind: ToolKind;
  readonly targets: readonly Target[];
  readonly blocks: readonly ToolCallBlock[];
}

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

function groupLocations(locations: readonly ToolCallLocationDto[]): Array<{ path: string; lines: number[] }> {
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
  for (const group of groups.values()) group.lines.sort((a, b) => a - b);
  return [...groups.values()];
}

function buildTargets(item: TimelineToolCallItemDto, root: string): Target[] {
  const order: Array<{ path: string; lines: number[] }> = [];
  const byKey = new Map<string, { path: string; lines: number[] }>();

  function ensure(path: string): { path: string; lines: number[] } {
    const key = pathKey(path);
    const existing = byKey.get(key);
    if (existing !== undefined) return existing;
    const created = { path, lines: [] };
    byKey.set(key, created);
    order.push(created);
    return created;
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

  return order.map((entry) => {
    const display = displayPath(entry.path, root);
    const split = splitPath(display);
    return {
      path: entry.path,
      display,
      directory: split.directory,
      name: split.name,
      lines: [...entry.lines].sort((a, b) => a - b),
    };
  });
}

export function buildToolCallView(item: TimelineToolCallItemDto, root: string): ToolCallView {
  const targets = buildTargets(item, root);
  const targetsByKey = new Map(targets.map((target) => [pathKey(target.path), target]));
  const blocks: ToolCallBlock[] = [];
  const terminals = new Set<string>();
  const sessions = new Set<string>();

  for (const entry of item.content) {
    switch (entry.type) {
      case "diff": {
        const oldText = (entry.oldText ?? "").replace(/\r\n?/g, "\n");
        const newText = entry.newText.replace(/\r\n?/g, "\n");
        if (oldText === newText) continue;
        const target = targetsByKey.get(pathKey(entry.path));
        if (target === undefined) continue;
        blocks.push({ type: "diff", target, oldText, newText });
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

export function toolCallExpandVersion(state: AcpState, taskScope: string, item: TimelineToolCallItemDto): string {
  const toolExp = state.isExpanded(makeToolExpandKey(taskScope, item.seq), item.status === "failed") ? "1" : "0";
  const diffExp = state.expandedSignatureForPrefix(makeDiffExpandPrefix(taskScope, item.seq));
  return diffExp.length > 0 ? `${toolExp};${diffExp}` : toolExp;
}

export function inferDiffStatus(oldText: string, newText: string): CustomDiffFileStatus {
  if (oldText.length === 0 && newText.length > 0) return "added";
  if (oldText.length > 0 && newText.length === 0) return "deleted";
  return "modified";
}
