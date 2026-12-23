import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const compiled = await build({
  stdin: {
    contents: `export * from './gui/session'; export * from './gui/persistence'; export * from './gui/rpc-client';`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { CardSession, createPersistence, sha256, evaluate } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);
const address = { serverKey: "local", sessionId: "s", messageId: "m", partIndex: 0, fenceIndex: 1 };
const card = { address, key: "card", source: "预算 🎨", kind: "unique" };
const files = new Map();
let holdSave;
let writes = 0;
const app = {
  PluginDataDir: () => "/private/plugin",
  async ReadDataFileAsync(p) {
    return files.get(p) ?? null;
  },
  async ListDataDirAsync() {
    return Array.from(files.keys(), (name) => ({ name, isDir: false }));
  },
  async WriteDataFileAsync(p, value) {
    writes++;
    if (holdSave) await holdSave.promise;
    files.set(p, value);
    return { ok: true };
  },
  async DeleteDataFileAsync(p) {
    return files.delete(p);
  },
};
const persistence = createPersistence(app);
const gate = () => {
  let resolve, reject;
  const promise = new Promise((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
};
for (const s of ["", "abc", card.source, "\ud800", "x".repeat(56), "y".repeat(32_000)])
  assert.equal(sha256(s), createHash("sha256").update(s).digest("hex"));
const response = (label) => ({
  v: 1,
  profile: "chat-1",
  ok: true,
  document: {
    v: 1,
    profile: "chat-1",
    root: { kind: "card", children: [{ kind: "button", label, action: { kind: "insertDraft", text: label } }] },
  },
});
let generation = 1;
const queue = [];
function session() {
  const epoch = generation;
  return new CardSession(card, {
    current: () => generation === epoch,
    changed() {},
    storage: persistence,
    online: () => true,
    retry: () => () => {},
    evaluate(inputs) {
      const wait = gate();
      queue.push({ inputs, ...wait });
      return wait.promise;
    },
  });
}
const controller = session();
const initial = controller.update();
await setImmediate();
assert.deepEqual(queue[0].inputs, {});
queue.shift().resolve(response("48k"));
await initial;
const first = controller.document;
assert.equal(writes, 0);
controller.edit("$history", [40], first);
controller.edit("$window", "128", first);
assert.equal(queue.length, 1);
assert.deepEqual(queue[0].inputs, { $history: [40] });
queue.shift().resolve(response("obsolete"));
await setImmediate();
assert.deepEqual(queue[0].inputs, { $history: [40], $window: "128" });
assert.equal(writes, 0);
holdSave = gate();
queue.shift().resolve(response("72k / 128"));
await setImmediate();
assert.equal(controller.document, first);
assert.equal(controller.phase, "pending");
holdSave.reject(new Error("disk full"));
await setImmediate();
holdSave = undefined;
assert.equal(controller.phase, "failed");
assert.equal(controller.notice, "errors.save");
assert.equal(controller.retryable, true);
assert.equal(controller.viewPhase, "pending");
assert.deepEqual(controller.committed, {});
const retry = controller.update();
assert.deepEqual(queue[0].inputs, { $history: [40], $window: "128" });
queue.shift().resolve(response("72k / 128"));
await retry;
const success = controller.document;
const [path, body] = [...files][0];
assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ["address", "inputs", "profile", "sourceRevision", "version"]);
assert.deepEqual(await persistence.load(address, sha256(card.source)), {
  kind: "ok",
  inputs: controller.committed,
});
assert.deepEqual(await persistence.load(address, sha256("replaced")), { kind: "missing" });
assert.deepEqual(await persistence.load({ ...address, serverKey: "remote" }, sha256(card.source)), { kind: "missing" });
controller.edit("$history", [80], success);
generation++;
generation++;
queue.shift().resolve(response("late"));
await setImmediate();
controller.edit("$window", "64", success);
assert.equal(queue.length, 0);
assert.equal(files.get(path), body);
const restored = session();
const load = restored.update();
await setImmediate();
assert.deepEqual(queue[0].inputs, controller.committed);
queue.shift().resolve(response("restored"));
await load;
files.set(path, "not json");
const corrupt = session();
await corrupt.update();
assert.equal(corrupt.phase, "failed");
assert.equal(corrupt.notice, "errors.savedInputs");
assert.equal(corrupt.restoreOffered, true);
assert.equal(queue.length, 0);
assert.equal(files.get(path), "not json");
corrupt.restoreDefaults();
assert.deepEqual(queue[0].inputs, {});
queue.shift().resolve(response("48k"));
await setImmediate();
assert.equal(corrupt.phase, "ready");
const savedAddress = { ...address, messageId: "m2" };
const savedSource = "saved fail";
await persistence.save(savedAddress, sha256(savedSource), { $history: [8] }, () => true);
const savedSession = new CardSession(
  { address: savedAddress, key: "saved", source: savedSource, kind: "unique" },
  {
    current: () => true,
    changed() {},
    storage: persistence,
    online: () => true,
    retry: () => () => {},
    evaluate(inputs) {
      const wait = gate();
      queue.push({ inputs, ...wait });
      return wait.promise;
    },
  },
);
const savedUpdate = savedSession.update();
await setImmediate();
assert.deepEqual(queue[0].inputs, { $history: [8] });
queue.shift().resolve({ v: 1, profile: "chat-1", ok: false, code: "invalid_value", detail: "bad saved" });
await setImmediate();
assert.deepEqual(queue[0].inputs, {});
queue.shift().resolve(response("default"));
await savedUpdate;
assert.equal(savedSession.phase, "failed");
assert.equal(savedSession.notice, "errors.savedInputs");
assert.equal(savedSession.restoreOffered, true);
assert.equal(savedSession.retryable, false);
files.set(path, JSON.stringify({ ...JSON.parse(body), profile: "other" }));
assert.deepEqual(await persistence.load(address, sha256(card.source)), {
  kind: "corrupt",
  detail: "record_version",
});
files.set("unrelated", "keep");
await persistence.removeSession("remote", "s");
assert(files.has(path));
await persistence.removeSession("local", "s");
assert.deepEqual([...files.keys()], ["unrelated"]);
const request = { v: 1, profile: "chat-1", source: card.source, inputs: {} };
const rpc = async (status, json) =>
  evaluate(
    {
      async RpcAsync(id, method, input, opts) {
        assert.equal(id, "opencode-openui");
        assert.equal(method, "evaluate");
        assert.deepEqual(input, request);
        assert.equal(opts.server, "remote");
        assert.equal(opts.directory, "/captured");
        return { ok: status === 200, status, json };
      },
    },
    { server: "remote", directory: "/captured" },
    request,
  );
assert.equal((await rpc(200, { output: response("ok") })).ok, true);
assert.equal((await rpc(200, { output: {} })).code, "rpc_protocol");
assert.equal((await rpc(403, { message: "access denied" })).detail, "access denied");
for (const field of ["v", "profile", "inputs"]) {
  const failure = await rpc(400, { type: "rpc.invalid_input", message: `Invalid RPC input: ${field}` });
  assert.equal(failure.code, field === "inputs" ? "rpc_error" : "rpc_protocol");
}
const locales = await Promise.all(
  ["en", "zh"].map(async (id) =>
    JSON.parse(await readFile(new URL(`../gui/locales/${id}.json`, import.meta.url), "utf8")),
  ),
);
for (const [code, notice] of [
  ["syntax", "errors.syntax"],
  ["invalid_value", "errors.invalidValue"],
  ["limit", "errors.limit"],
  ["rpc_protocol", "errors.protocol"],
]) {
  const failed = session();
  const pending = failed.update();
  await setImmediate();
  queue
    .shift()
    .resolve({ v: 1, profile: "chat-1", ok: false, code, at: { statement: "root", line: 2 }, detail: "detail" });
  await pending;
  assert.equal(failed.notice, notice);
  assert.match(failed.diagnostic, /root.*2.*detail/);
  assert(locales.every((locale) => locale[notice]));
}
console.log(
  "PASS interactions: latest inputs, one request in flight, durable publication, retry, stale generation/document, draft checks, restore, saved-input fallback, cleanup, RPC boundary",
);

const gui = await build({
  entryPoints: [fileURLToPath(new URL("../gui/init.ts", import.meta.url))],
  format: "esm",
  write: false,
  bundle: true,
  plugins: [
    {
      name: "desktop-services",
      setup(b) {
        b.onResolve({ filter: /^(@opencode\/(plugin|ui)|\.\/card)$/ }, ({ path }) => ({ path, namespace: "host" }));
        b.onLoad({ filter: /.*/, namespace: "host" }, ({ path }) => ({
          contents:
            path === "@opencode/plugin"
              ? "export default { defineWindow: f => f };"
              : path === "@opencode/ui"
                ? `export default new Proxy({ col: (_, c) => c, text: s => s }, {
                    get: (ui, kind) => ui[kind] ?? ((props, children) => ({ kind, props, children }))
                  });`
                : `import { createCardRenderer as real } from ${JSON.stringify(fileURLToPath(new URL("../gui/card.ts", import.meta.url)))};
                   export function createCardRenderer(...args) {
                     const renderer = real(...args);
                     return { ...renderer, render: (view,model,cb) => ({model,cb,tree:renderer.render(view,model,cb)}) };
                   }`,
          resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        }));
      },
    },
  ],
});
const { default: setup } = await import(
  `data:text/javascript;base64,${Buffer.from(gui.outputFiles[0].text).toString("base64")}`
);
function signal() {
  const listeners = new Set();
  let version = 0;
  return {
    Connect(f) {
      listeners.add(f);
      return {
        Disconnect() {
          listeners.delete(f);
        },
      };
    },
    Version: () => version,
    Fire(...args) {
      version++;
      for (const f of listeners) f(...args);
    },
  };
}
const delayed = [];
globalThis.task = {
  defer(fn) {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fn();
    });
    return {
      cancel() {
        cancelled = true;
      },
    };
  },
  delay(seconds, fn) {
    const entry = { seconds, fn, cancelled: false, handle: null };
    const handle = {
      cancel() {
        entry.cancelled = true;
      },
    };
    entry.handle = handle;
    delayed.push(entry);
    return handle;
  },
};
async function takeDelay(seconds) {
  const index = delayed.findIndex((entry) => entry.seconds === seconds && !entry.cancelled);
  assert.notEqual(index, -1, `missing ${seconds}s delay`);
  const [entry] = delayed.splice(index, 1);
  await entry.fn();
  await setImmediate();
}
async function flushDelayed() {
  while (delayed.length) {
    const entry = delayed.shift();
    if (!entry.cancelled) await entry.fn();
  }
  await setImmediate();
  await setImmediate();
}
const hostSession = { id: "A", serverId: "local", directory: "/w", messagesVersion: 1 };
let serverKey = "local",
  online = true,
  bodyText = "card source",
  pendingRPC,
  failNextRpc = false;
let scans = 0,
  requests = 0;
const panels = [],
  copies = [];
const connected = signal(),
  routedChanged = signal(),
  sessionChanged = signal(),
  disposal = signal();
const services = {
  App: {
    ...app,
    Route: () => ({
      kind: "session",
      server: "sidecar",
      sessionId: hostSession.id,
      directory: hostSession.directory,
    }),
    RouteChanged: signal(),
  },
  Sessions: { Routed: () => hostSession, RoutedChanged: routedChanged, Changed: sessionChanged },
  Servers: {
    Current: () => serverKey,
    List: () => [{ key: serverKey, state: "ready" }],
    Endpoint: () => null,
    Health: () => ({ healthy: true }),
    Changed: signal(),
  },
  Server: {
    IsLive: () => true,
    EncodeUri: encodeURIComponent,
    Connected: connected,
    OnEvent: () => signal(),
    async RequestAsync(_, path) {
      let json;
      if (path.endsWith("inbox")) json = { data: [] };
      else if (path.endsWith("cursor=last")) json = { data: [], cursor: {} };
      else {
        scans++;
        json = {
          data: [
            {
              id: "m",
              type: "assistant",
              time: { completed: 1 },
              content: [{ type: "text", text: `\`\`\`openui\n${bodyText}\n\`\`\`` }],
            },
          ],
          cursor: { next: "last" },
        };
      }
      return { ok: true, status: 200, text: JSON.stringify(json), json };
    },
    async RpcAsync(_id, _method, input) {
      requests++;
      if (pendingRPC) await pendingRPC.promise;
      if (failNextRpc) {
        failNextRpc = false;
        return { ok: false, status: 0, json: {} };
      }
      const output = response("draft");
      output.document.root.children.push({
        kind: "form",
        name: "budget",
        actions: [],
        fields: [
          {
            name: "history",
            control: {
              kind: "slider",
              variant: "discrete",
              bind: "$history",
              min: 0,
              max: 96,
              step: 8,
              value: input.inputs.$history ?? [16],
            },
          },
          {
            name: "window",
            control: {
              kind: "select",
              bind: "$window",
              value: input.inputs.$window ?? "64",
              options: [
                { value: "64", label: "64" },
                { value: "128", label: "128" },
              ],
            },
          },
        ],
      });
      return { ok: true, status: 200, json: { output } };
    },
  },
  Composer: { Active: () => online, InsertText: (t) => copies.push(t) },
  System: { CopyText: (text) => copies.push(text) },
  Store: {
    SessionValue: () => {
      let value = null;
      return {
        Get: () => value,
        Set: (_id, next) => {
          value = next;
        },
      };
    },
  },
  I18n: { T: (k) => k, Locale: () => ({ id: "en" }) },
  Layout: { OpenPanel: (...args) => panels.push(args) },
};
let codeSpec, panelSpec;
setup({
  services,
  GetService: (key) => services[key],
  CreateSignal: signal,
  Disposing: disposal,
  AddCodeBlock(spec) {
    codeSpec = spec;
  },
  AddPanel(spec) {
    panelSpec = spec;
  },
});
const view = { dark: false, Memo: (_k, _v, fn) => fn(), Handler: (fn) => fn };
const inline = (props = {}) => codeSpec.render(view, { code: bodyText, language: "openui", sessionId: "A", ...props });
const panel = () => panelSpec.render(view, { active: true, sessionId: "A" });
function nodes(tree) {
  return Array.isArray(tree) ? tree.flatMap(nodes) : tree ? [tree, ...nodes(tree.children)] : [];
}
const widget = (card, kind) => nodes(card.tree).find((node) => node.kind === kind).props;
assert.deepEqual(codeSpec.languages, ["openui"]);
assert.equal(panelSpec.width, 440);
assert.equal(inline({ sessionId: "B" }), null);
const streaming = inline({ streaming: true });
assert(nodes(streaming).some((node) => node.kind === "loader"));
assert(!nodes(streaming).some((node) => typeof node === "string"));
assert.equal(scans, 0);
const resolving = inline();
assert(nodes(resolving).some((node) => node.kind === "loader"));
assert(!nodes(resolving).some((node) => typeof node === "string"));
await setImmediate();
inline();
await setImmediate();
const a1 = inline();
assert.equal(a1.model.phase, "ready");
assert.equal(requests, 1);
const draft = widget(a1, "button");
assert.equal(draft.disabled, false);
assert.equal(draft.text, "buttons.copyDraft");
assert.equal(typeof draft.onPress, "function");
assert(nodes(a1.tree).includes("draft"));
assert(!nodes(a1.tree).includes("errors.draftUnavailable"));
draft.onPress();
assert.deepEqual(copies, ["draft"]);
assert.equal(widget(inline(), "button").text, "buttons.copied");
await takeDelay(1.6);
assert.equal(widget(inline(), "button").text, "buttons.copyDraft");
a1.cb.onOpenPanel();
const p1 = panel();
assert.deepEqual(p1.model.document, a1.model.document);
assert.equal(p1.model.panel, true);
pendingRPC = gate();
widget(a1, "slider").onChange({ numberValue: 8, committed: true });
await setImmediate();
assert.equal(requests, 2);
const pendingPanel = panel();
assert.equal(pendingPanel.model.phase, "pending");
assert.equal(pendingPanel.model.notice, undefined);
assert.equal(widget(pendingPanel, "slider").value, 8);
assert.equal(widget(pendingPanel, "select").disabled, false);
assert.equal(widget(pendingPanel, "button").disabled, true);
widget(pendingPanel, "select").onChange({ value: "128" });
assert.equal(widget(inline(), "select").value, "128");
assert.equal(requests, 2);
online = false;
connected.Fire(false);
const offline = inline();
assert.equal(offline.model.notice, undefined);
assert.equal(offline.model.interactive, false);
assert.equal(offline.model.document, a1.model.document);
assert.equal(widget(offline, "slider").disabled, true);
p1.cb.onOpenPanel();
assert.equal(copies.length, 1);
assert.equal(panels.length, 1);
online = true;
connected.Fire(true);
hostSession.id = "B";
routedChanged.Fire();
assert.equal(inline(), null);
hostSession.id = "A";
routedChanged.Fire();
inline();
await setImmediate();
inline();
await setImmediate();
assert.equal(requests, 2);
pendingRPC.resolve();
pendingRPC = undefined;
await setImmediate();
const a2 = inline();
assert.equal(requests, 3);
assert.equal(a2.model.phase, "ready");
assert.equal(widget(a2, "button").disabled, false);
assert.equal(typeof widget(a2, "button").onPress, "function");
failNextRpc = true;
widget(a2, "slider").onChange({ numberValue: 24, committed: true });
await setImmediate();
const retrying = inline();
assert.equal(retrying.model.phase, "pending");
assert.equal(retrying.model.notice, undefined);
assert.equal(widget(retrying, "button").disabled, true);
await takeDelay(0.5);
await setImmediate();
const recovered = inline();
assert.equal(recovered.model.phase, "ready");
assert.equal(recovered.model.notice, undefined);
assert.equal(widget(recovered, "slider").value, 24);
serverKey = "different";
assert.equal(inline(), null);
assert.deepEqual(copies, ["draft"]);
serverKey = "local";
bodyText = "replacement";
hostSession.messagesVersion++;
sessionChanged.Fire(hostSession);
panel();
await setImmediate();
assert.deepEqual(panel(), ["panel.empty"]);
disposal.Fire();
a2.cb.onOpenPanel();
assert.equal(panels.length, 1);
delete globalThis.task;
console.log(
  "PASS window integration: bordered loading, copy draft, shared panel, silent offline, auto retry, A→B→A during RPC, server mismatch, replaced source, disposal",
);
