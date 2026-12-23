import { DISPLAY_LIMITS } from "../shared/display";
import { isRecord } from "../shared/display-guard";

export interface CardAddress {
  serverKey: string;
  sessionId: string;
  messageId: string;
  partIndex: number;
  fenceIndex: number;
}

export function addressKey(a: CardAddress): string {
  return JSON.stringify([a.serverKey, a.sessionId, a.messageId, a.partIndex, a.fenceIndex]);
}

export type Located = { kind: "unique"; key: string; address: CardAddress; source: string };
type Match = Located | { kind: "ambiguous" | "readonly" | "missing" };
type Container = number | ">";

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function continuation(line: string, containers: Container[]) {
  let rest = line;
  let depth = 0;
  for (const container of containers) {
    if (container === ">") {
      const marker = /^ {0,3}>[ \t]?/.exec(rest);
      if (!marker) break;
      rest = rest.slice(marker[0].length);
    } else if (rest.startsWith(" ".repeat(container))) rest = rest.slice(container);
    else if (rest.trim() === "") rest = "";
    else break;
    depth++;
  }
  return { rest, depth };
}

// Tabs denote four-column stops in Markdown indentation, but remain literal in code.
function expandContainerTabs(line: string): string {
  if (!line.includes("\t")) return line;
  return line.replace(/^[ \t>\d+.*)-]*/, (prefix) => {
    let expanded = "";
    for (const char of prefix) expanded += char === "\t" ? " ".repeat(4 - (expanded.length % 4)) : char;
    return expanded;
  });
}

function stripColumns(line: string, columns: number): string {
  let i = 0,
    column = 0;
  while (i < line.length && column < columns) {
    column += line[i++] === "\t" ? 4 - (column % 4) : 1;
  }
  return " ".repeat(Math.max(0, column - columns)) + line.slice(i);
}

function htmlBlockEnd(line: string): RegExp | undefined {
  if (/^ {0,3}<!--/.test(line)) return /-->/;
  if (/^ {0,3}<\?/.test(line)) return /\?>/;
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/;
  if (/^ {0,3}<![A-Z]/i.test(line)) return />/;
  if (/^ {0,3}<(?:script|pre|style|textarea)(?:[ \t]|>|$)/i.test(line)) return /<\/(?:script|pre|style|textarea)>/i;
  if (
    /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i.test(
      line,
    )
  )
    return /^[ \t]*$/;
}

export function scanFences(text: string, visit: (source: string, ordinal: number, closed: boolean) => void) {
  if (!/(?:`{3}|~{3})/.test(text)) return;
  if (/\r(?!\n)/.test(text)) throw new Error("history_line_endings");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length > 80_000) throw new Error("history_lines");
  const containers: Container[] = [];
  let ordinal = -1;
  let htmlEnd: RegExp | undefined;
  let blockStart = true;
  let uncertainTag = false;
  let uncertainOrdinal = false;
  let fence: { marker: string; indent: number; body?: string[] } | undefined;
  function finish(closed: boolean) {
    if (fence?.body) visit(fence.body.join("").replace(/\r?\n$/, ""), ordinal, closed && !uncertainOrdinal);
    fence = undefined;
  }
  for (const raw of lines) {
    const crlf = raw.endsWith("\r");
    const original = crlf ? raw.slice(0, -1) : raw;
    const line = expandContainerTabs(original);
    let { rest, depth } = continuation(line, containers);
    if (depth < containers.length) {
      finish(false);
      containers.length = depth;
      htmlEnd = undefined;
      uncertainTag = false;
      blockStart = true;
    }
    if (htmlEnd) {
      if (htmlEnd.test(rest)) {
        htmlEnd = undefined;
        blockStart = true;
      }
      continue;
    }
    if (fence) {
      const end = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest);
      if (end?.[1]?.startsWith(fence.marker)) {
        finish(true);
        blockStart = true;
      } else if (fence.body) {
        const indent = Math.min(fence.indent, /^ */.exec(rest)![0].length);
        fence.body.push(stripColumns(original, line.length - rest.length + indent) + (crlf ? "\r\n" : "\n"));
      }
      continue;
    }
    for (;;) {
      const quote = /^ {0,3}>[ \t]?/.exec(rest);
      if (quote) {
        containers.push(">");
        rest = rest.slice(quote[0].length);
      } else {
        const item = /^( {0,3}(?:[-+*]|\d{1,9}[.)]))(?: {1,4}(?! )| |$)/.exec(rest);
        if (!item) break;
        rest = rest.slice(item[0].length);
        containers.push(rest.trim() ? item[0].length : item[1]!.length + 1);
      }
      if (containers.length > 32) throw new Error("history_depth");
      blockStart = true;
    }
    const end = htmlBlockEnd(rest);
    if (end) {
      if (!end.test(rest)) htmlEnd = end;
      blockStart = true;
      continue;
    }
    if (/^[ \t]*$/.test(rest)) {
      uncertainTag = false;
      blockStart = true;
      continue;
    }
    // A complete standalone tag starts an HTML block only outside a paragraph.
    if (
      /^ {0,3}(?:<[A-Za-z][A-Za-z\d-]*(?:[ \t]+[A-Za-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z\d-]*[ \t]*>)[ \t]*$/.test(
        rest,
      )
    ) {
      if (blockStart) htmlEnd = /^[ \t]*$/;
      else uncertainTag = true;
    }
    blockStart = false;
    const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(rest);
    if (!open) continue;
    const indent = open[1]!,
      marker = open[2]!,
      info = open[3]!;
    if (marker[0] === "`" && info.includes("`")) continue;
    if (uncertainTag) uncertainOrdinal = true;
    ordinal++;
    const language = info.trim().split(/\s+/, 1)[0]?.toLowerCase();
    if (language && /[\\&]/.test(language)) throw new Error("history_language");
    fence = { marker, indent: indent.length, body: language === "openui" ? [] : undefined };
  }
  finish(false);
}

export class HistoryIndex {
  private readonly positions = new Map<string, Located>();
  // Completed assistant text fences are the only interactive candidates. Other occurrences
  // (reasoning, tools, user messages, inbox, unfinished replies) are shadows and must not make
  // an otherwise unique assistant card ambiguous.
  private readonly candidates = new Map<string, Located | null>();
  private readonly shadows = new Set<string>();

  add(source: string, address?: CardAddress) {
    const normalized = normalizeNewlines(source);
    if (normalized.length > DISPLAY_LIMITS.sourceChars + 1) return;
    if (address && source.length <= DISPLAY_LIMITS.sourceChars) {
      const key = addressKey(address);
      const located: Located = { kind: "unique", source, address, key };
      this.positions.set(key, located);
      this.candidates.set(normalized, this.candidates.has(normalized) ? null : located);
    } else {
      this.shadows.add(normalized);
    }
  }

  private lookup(source: string): Located | null | undefined {
    if (this.candidates.has(source)) return this.candidates.get(source)!;
    return undefined;
  }

  inline(code: string): Match {
    const exact = normalizeNewlines(code);
    const first = this.lookup(exact);
    const second = exact.endsWith("\n") ? this.lookup(exact.slice(0, -1)) : undefined;
    if ((first !== undefined && second !== undefined) || first === null || second === null)
      return { kind: "ambiguous" };
    const candidate = first !== undefined ? first : second;
    if (candidate) return this.panel(candidate.key);
    const shadow = this.shadows.has(exact) || (exact.endsWith("\n") && this.shadows.has(exact.slice(0, -1)));
    return shadow ? { kind: "readonly" } : { kind: "missing" };
  }

  panel(key: string): Match {
    const located = this.positions.get(key);
    if (!located) return { kind: "missing" };
    const exact = normalizeNewlines(located.source);
    if (this.candidates.get(exact) !== located) return { kind: "ambiguous" };
    if (this.candidates.has(exact + "\n") || (exact.endsWith("\n") && this.candidates.has(exact.slice(0, -1))))
      return { kind: "ambiguous" };
    return located;
  }
}

export async function readHistory(
  server: ServerService,
  session: Pick<Session, "serverId" | "id" | "directory">,
  current: () => boolean,
): Promise<HistoryIndex> {
  const index = new HistoryIndex();
  const messages = new Set<string>();
  const cursors = new Set<string>();
  const deadline = Date.now() + 60_000;
  let characters = 0,
    tokens = 0;
  const base = `/api/session/${server.EncodeUri(session.id)}`;
  const list = `${base}/message?limit=200`;
  let path = `${list}&order=asc`;
  function guard() {
    if (!current() || Date.now() > deadline) throw new Error("history_expired");
  }
  async function get(path: string) {
    guard();
    const res = await server.RequestAsync<unknown>("GET", path, undefined, {
      server: session.serverId,
      directory: session.directory,
      timeout: 12,
    });
    guard();
    if (!res.ok || !isRecord(res.json) || !Array.isArray(res.json.data)) throw new Error("history_page");
    characters += res.text.length || JSON.stringify(res.json).length;
    if (characters > 8_000_000) throw new Error("history_size");
    return { data: res.json.data as unknown[], cursor: res.json.cursor };
  }
  function exclude(value: unknown, depth = 0) {
    if (++tokens > 250_000 || depth > 40) throw new Error("history_limit");
    if (typeof value === "string") {
      // Tool and unknown parts can expose a string directly as a code block.
      index.add(value);
      scanFences(value, (s) => index.add(s));
    } else if (value && typeof value === "object") for (const child of Object.values(value)) exclude(child, depth + 1);
  }
  for (;;) {
    const page = await get(path);
    if (page.data.length > 200 || !isRecord(page.cursor)) throw new Error("history_page");
    const next = page.cursor.next;
    if (!page.data.length) {
      if (next != null) throw new Error("history_cursor");
      break;
    }
    if (typeof next !== "string" || !next.length || next.length > 4096 || cursors.has(next) || cursors.size >= 100)
      throw new Error("history_cursor");
    cursors.add(next);
    for (const message of page.data) {
      if (
        !isRecord(message) ||
        typeof message.type !== "string" ||
        typeof message.id !== "string" ||
        !message.id ||
        messages.has(message.id)
      )
        throw new Error("history_message");
      const messageId = message.id;
      messages.add(messageId);
      if (message.type !== "assistant") {
        if (["user", "synthetic", "system"].includes(message.type) && typeof message.text !== "string")
          throw new Error("history_text");
        exclude(message);
        continue;
      }
      if (!Array.isArray(message.content) || !isRecord(message.time)) throw new Error("history_assistant");
      for (const [name, value] of Object.entries(message)) if (name !== "content") exclude(value);
      const completed = typeof message.time.completed === "number" && Number.isFinite(message.time.completed);
      for (const [partIndex, part] of message.content.entries()) {
        if (!isRecord(part) || typeof part.type !== "string") throw new Error("history_part");
        if ((part.type === "reasoning" || part.type === "text") && typeof part.text !== "string")
          throw new Error("history_text");
        if (part.type !== "text" || !completed || typeof part.text !== "string") {
          exclude(part);
          continue;
        }
        for (const [name, value] of Object.entries(part)) if (name !== "text") exclude(value);
        scanFences(part.text, (source, fenceIndex, closed) =>
          index.add(
            source,
            closed
              ? {
                  serverKey: session.serverId,
                  sessionId: session.id,
                  messageId,
                  partIndex,
                  fenceIndex,
                }
              : undefined,
          ),
        );
      }
    }
    path = `${list}&cursor=${server.EncodeUri(next)}`;
  }
  const inbox = await get(`${base}/inbox`);
  for (const item of inbox.data) {
    if (!isRecord(item) || typeof item.type !== "string" || !isRecord(item.payload)) throw new Error("history_inbox");
    if (["user", "synthetic"].includes(item.type) && typeof item.payload.text !== "string")
      throw new Error("history_inbox");
    exclude(item);
  }
  guard();
  return index;
}
