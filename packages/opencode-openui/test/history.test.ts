import { expect, it } from "vitest";

import { addressKey, readHistory } from "../gui/history";

const session = { serverId: "local", id: "session-1", directory: "/project" };
const address = { serverKey: "local", sessionId: "session-1", messageId: "reply", partIndex: 1, fenceIndex: 1 };
const source = 'root = Card([title])\ntitle = Label("Hello")';
const fence = "```openui\n" + source + "\n```";

function reply(id: string) {
  return {
    id,
    type: "assistant",
    time: { completed: 10 },
    content: [
      { type: "reasoning", text: fence },
      { type: "text", text: ("```ts\nconst x = 1\n```\n\n" + fence).replaceAll("\n", "\r\n") },
    ],
  };
}

function readPages(pages: unknown[][], inbox: unknown[] = []) {
  const server = {
    EncodeUri: encodeURIComponent,
    async RequestAsync(_method: string, path: string) {
      const url = new URL(path, "http://localhost");
      const page = Number(url.searchParams.get("cursor") ?? 0);
      const data = pages[page] ?? [];
      const json = url.pathname.endsWith("/inbox")
        ? { data: inbox }
        : { data, cursor: { next: data.length ? String(page + 1) : null } };
      return { ok: true, status: 200, json, text: JSON.stringify(json) };
    },
  } as ServerService;
  return readHistory(server, session, () => true);
}

it("binds the timeline and the panel to the same completed assistant part and fence", async () => {
  const index = await readPages(
    [[{ id: "user", type: "user", text: fence }], [reply("reply")]],
    [{ type: "user", payload: { text: fence } }],
  );
  const match = index.inline(source + "\n");
  expect(match).toMatchObject({ kind: "unique", address, source: source.replaceAll("\n", "\r\n") });
  expect(index.panel(addressKey(address))).toEqual(match);
  expect(index.inline("unseen")).toEqual({ kind: "missing" });
});

it("keeps user, inbox, unfinished, and non-body assistant content read-only", async () => {
  const code = (label: string) => fence.replace("Hello", label);
  const index = await readPages(
    [
      [
        { id: "user", type: "user", text: code("user") },
        { id: "stream", type: "assistant", time: {}, content: [{ type: "text", text: code("stream") }] },
        {
          id: "reply",
          type: "assistant",
          time: { completed: 10 },
          content: [
            { type: "reasoning", text: code("reasoning") },
            { type: "tool", output: code("tool") },
            { type: "text", text: code("unclosed").slice(0, -3) },
          ],
        },
      ],
    ],
    [{ type: "user", payload: { text: code("inbox") } }],
  );

  for (const label of ["user", "stream", "reasoning", "tool", "unclosed", "inbox"]) {
    expect(index.inline(source.replace("Hello", label)), label).toEqual({ kind: "readonly" });
  }
});

it("disables both locations when a second completed reply repeats the same card on a later page", async () => {
  const index = await readPages([[reply("reply")], [reply("duplicate")]]);
  expect(index.inline(source)).toEqual({ kind: "ambiguous" });
  for (const messageId of ["reply", "duplicate"]) {
    expect(index.panel(addressKey({ ...address, messageId }))).toEqual({ kind: "ambiguous" });
  }
});
