import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../gui/history.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
});
const { readHistory, addressKey } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const route = { id: "s/1", serverId: "local", directory: "/workspace" };
const base = "/api/session/s%2F1";
const block = (s) => "```openui\n" + s + "\n```";
const text = (s) => ({ type: "text", text: s });
const assistant = (id, ...content) => ({ id, type: "assistant", time: { completed: 12 }, content });
async function scan(pages, inbox = [], session = route, current = () => true) {
  let i = 0;
  const paths = [];
  const index = await readHistory(
    {
      EncodeUri: encodeURIComponent,
      async RequestAsync(method, path, body, opts) {
        assert.equal(method, "GET");
        assert.equal(body, undefined);
        assert.equal(opts.directory, session.directory);
        assert.equal(opts.server, session.serverId);
        paths.push(path);
        const json = path === `${base}/inbox` ? { data: inbox } : pages[i++];
        return { status: 200, ok: true, text: JSON.stringify(json), json };
      },
    },
    session,
    current,
  );
  return { index, paths };
}
const page = (data, next = null) => ({ data, cursor: { next } });
const original = assistant(
  "m1",
  { type: "reasoning", text: block("reasoning-only") + "\n" + block("reasoning") },
  text(
    [
      "````md",
      block("nested example"),
      "````",
      "~~~js",
      "x".repeat(32_001),
      "~~~",
      "> -   ~~~~OpEnUi extra",
      ">     exact  ",
      ">     ~~~~~",
      "",
      "  ```openui",
      "   indented",
      "  ```",
      "",
      "- list item",
      "  ```openui",
      "  listed",
      "  ```",
      block("ambiguous"),
      block("blank\n"),
      block("blank"),
      block("same message"),
      block("same message"),
      block("inbox"),
      block("user"),
      block("tool"),
      block("reasoning"),
      "```openui",
      "unfinished",
    ].join("\r\n"),
  ),
);
const second = assistant("m2", text(block("ambiguous")), {
  type: "tool",
  result: { text: block("tool-only") + "\n" + block("tool") },
});
const pages = [
  page([original], "opaque+/="),
  page([second, { type: "user", id: "user", text: block("user-only") + "\n" + block("user") }], "end"),
  page([]),
];
const { index, paths } = await scan(pages, [
  { type: "user", payload: { text: block("inbox-only") + "\n" + block("inbox") } },
]);
assert.deepEqual(paths, [
  `${base}/message?limit=200&order=asc`,
  `${base}/message?limit=200&cursor=opaque%2B%2F%3D`,
  `${base}/message?limit=200&cursor=end`,
  `${base}/inbox`,
]);
const match = index.inline("exact  \r\n");
assert.equal(match.kind, "unique");
assert.deepEqual(match.address, { serverKey: "local", sessionId: "s/1", messageId: "m1", partIndex: 1, fenceIndex: 2 });
assert.deepEqual(index.panel(match.key), match);
assert.equal(index.inline("exact").kind, "missing");
assert.equal(index.inline("nested example").kind, "missing");
assert.equal(index.inline(" indented").kind, "unique");
assert.equal(index.inline("listed").kind, "unique");
for (const s of ["reasoning", "inbox", "user", "tool"]) assert.equal(index.inline(s).kind, "unique", s);
for (const s of ["ambiguous", "same message", "blank", "blank\n", "blank\n\n"])
  assert.equal(index.inline(s).kind, "ambiguous", s);
for (const s of ["reasoning-only", "inbox-only", "user-only", "tool-only", "unfinished"])
  assert.equal(index.inline(s).kind, "readonly", s);
const contexts = await scan([
  page(
    [
      assistant(
        "markdown",
        text(
          [
            "<div>",
            block("in html"),
            "</div>",
            "",
            '<widget title="body">',
            block("in custom html"),
            "",
            "<!--",
            block("in comment"),
            "-->",
            "<https://example.com>",
            block("after autolink"),
            "- item",
            "-",
            "  ```openui",
            "  in empty list item",
            "  ```",
            "  ```openui",
            "\tbody",
            "  ```",
          ].join("\n"),
        ),
      ),
      { type: "user", id: "tabs", text: "  ```openui\n\tbody\n```" },
    ],
    "end",
  ),
  page([]),
]);
assert.equal(contexts.index.inline("in html").kind, "missing");
assert.equal(contexts.index.inline("in comment").kind, "missing");
assert.equal(contexts.index.inline("in custom html").kind, "missing");
assert.equal(contexts.index.inline("after autolink").address.fenceIndex, 0);
assert.equal(contexts.index.inline("in empty list item").kind, "unique");
assert.equal(contexts.index.inline("  body").kind, "unique");
const tabConflict = await scan([
  page(
    [
      assistant("spaces", text(block("  root = Card([])"))),
      { type: "user", id: "tab", text: "  ```openui\n\troot = Card([])\n```" },
      assistant("literal", text(block("\tkeep\ttabs"))),
    ],
    "end",
  ),
  page([]),
]);
assert.equal(tabConflict.index.inline("  root = Card([])").address.messageId, "spaces");
assert.equal(tabConflict.index.inline("\tkeep\ttabs").kind, "unique");
const crlf = await scan([page([assistant("crlf", text(block("a\r\nb")))], "end"), page([])]);
assert.equal(crlf.index.inline("a\nb\n").source, "a\r\nb");
const remote = await scan(pages, [], { ...route, serverId: "remote" });
assert.notEqual(remote.index.inline("exact  ").key, match.key);
assert.equal(remote.index.panel(match.key).kind, "missing");
const updated = await scan([
  page([assistant("m1", text(""), text(block("a") + "\n" + block("b") + "\n" + block("replacement")))], "end"),
  page([]),
]);
assert.equal(updated.index.panel(match.key).source, "replacement");
assert.equal(updated.index.inline("exact  ").kind, "missing");
assert.equal(match.key, addressKey(match.address));
const incomplete = await scan([
  page([{ ...assistant("pending", text(block("still streaming"))), time: { created: 1 } }], "end"),
  page([]),
]);
assert.equal(incomplete.index.inline("still streaming").kind, "readonly");
await assert.rejects(scan([page([original], "again"), page([second], "again")]));
await assert.rejects(scan([page([original])]));
await assert.rejects(scan([{ data: {} }]));
await assert.rejects(scan([page([original], "n"), page([original], "m"), page([])]));
await assert.rejects(scan([page([])], [null]));
let checks = 0;
await assert.rejects(scan(pages, [], route, () => ++checks < 4));
console.log(
  "PASS history: pagination through empty page, exclusions, fence ordinals and whitespace, identity, replacement, malformed and superseded scans",
);
