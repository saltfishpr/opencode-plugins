import { GENUI_MAX_SOURCE_LENGTH } from "../src/schema";

interface HistoryPage {
  data: { id: string; type: string; content?: { type: string; text?: string }[] }[];
  cursor?: { next?: string };
}

export function codeTarget(code: string) {
  const exact = code.replace(/\r\n/g, "\n");
  return { exact, withoutTrailingLF: exact.endsWith("\n") ? exact.slice(0, -1) : exact };
}

export type HistoryTarget = ReturnType<typeof codeTarget> | { key: string };
export type Match = { kind: "unique"; key: string; source: string } | { kind: "ambiguous" };

// Consume other fenced blocks as well: a Markdown example may itself contain a genui fence.
function fences(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const result: string[] = [];
  let mark = "",
    start = 0,
    genui = false;
  for (let i = 0; i < lines.length; i++) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (!match) continue;
    const marker = match[1]!,
      info = match[2]!.trim();
    if (!mark) {
      if (marker[0] === "`" && info.includes("`")) continue;
      mark = marker;
      genui = info.toLowerCase() === "genui";
      start = i + 1;
    } else if (marker.startsWith(mark) && !info) {
      if (genui) result.push(lines.slice(start, i).join("\n"));
      mark = "";
    }
  }
  return result;
}

export class HistoryIndex {
  private readonly bySource = new Map<string, string | null>();

  constructor(private readonly byKey: ReadonlyMap<string, string>) {
    for (const [key, source] of byKey) this.bySource.set(source, this.bySource.has(source) ? null : key);
  }

  match(target: HistoryTarget): Match | undefined {
    let source: string | undefined;
    if ("key" in target) source = this.byKey.get(target.key);
    else if (this.bySource.has(target.exact)) {
      if (target.exact !== target.withoutTrailingLF && this.bySource.has(target.withoutTrailingLF))
        return { kind: "ambiguous" };
      source = target.exact;
    } else source = target.withoutTrailingLF;
    if (source === undefined) return;
    const key = this.bySource.get(source);
    if (key === null) return { kind: "ambiguous" };
    if (key !== undefined) return { kind: "unique", key, source };
  }
}

export async function readHistory(
  server: ServerService,
  session: Pick<Session, "id" | "serverId">,
  current: () => boolean,
): Promise<HistoryIndex | undefined> {
  const keys = new Map<string, string>();
  const cursors = new Set<string>();
  const base = `/api/session/${server.EncodeUri(session.id)}/message?limit=200`;
  let path = `${base}&order=asc`;
  while (current()) {
    const res = await server.RequestAsync<HistoryPage>("GET", path, undefined, { server: session.serverId });
    if (!current() || !res.ok || !Array.isArray(res.json?.data)) return;
    for (const message of res.json.data) {
      if (message.type !== "assistant" || !message.id) continue;
      let ordinal = 0;
      for (const part of message.content ?? []) {
        if (part.type !== "text" || typeof part.text !== "string") continue;
        for (const source of fences(part.text)) {
          const key = JSON.stringify([session.serverId, session.id, message.id, ordinal++]);
          if (source.length <= GENUI_MAX_SOURCE_LENGTH) keys.set(key, source);
        }
      }
    }
    const next = res.json.cursor?.next;
    if (!next) return new HistoryIndex(keys);
    if (cursors.has(next)) return;
    cursors.add(next);
    path = `${base}&cursor=${server.EncodeUri(next)}`;
  }
}
