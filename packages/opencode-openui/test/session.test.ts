import { EventEmitter, once } from "node:events";
import { expect, it, vi } from "vitest";

import { addressKey, type Located } from "../gui/history";
import { createPersistence } from "../gui/persistence";
import { CardSession } from "../gui/session";
import type { OpenUIInputs } from "../shared/inputs";
import { evaluateOpenUI } from "../src/evaluate";
import { planCard } from "./plan-card";

const address = { serverKey: "local", sessionId: "session-1", messageId: "reply", partIndex: 0, fenceIndex: 0 };
const preferences = planCard('FormControl("Note", Input("note"))');
const note = "field:prefs/note";

function openCard(
  files: Map<string, string>,
  source = preferences,
  evaluate = (inputs: OpenUIInputs) => evaluateOpenUI(source, inputs),
) {
  const app = {
    PluginDataDir: () => "/cards",
    ReadDataFileAsync: async (path: string) => files.get(path) ?? null,
    ListDataDirAsync: async () =>
      Array.from(files.keys(), (name) => ({ name, path: name, isDir: false, size: 0, modified: 0 })),
    WriteDataFileAsync: async (path: string, text: string) => {
      files.set(path, text);
      return { ok: true };
    },
  } as AppService;
  const located: Located = { kind: "unique", address, key: addressKey(address), source };
  const updates = new EventEmitter();
  const card = new CardSession(located, {
    storage: createPersistence(app),
    evaluate,
    current: () => true,
    online: () => true,
    retry: () => {
      throw new Error("Unexpected retry");
    },
    changed: () => {
      if (card.phase === "ready" || card.phase === "failed") updates.emit("settled");
    },
  });
  async function change(action: () => void, expectedPhase: "ready" | "failed" = "ready") {
    const done = once(updates, "settled");
    action();
    await done;
    expect(card.phase, card.diagnostic).toBe(expectedPhase);
  }
  return { card, change };
}

it("only displays and persists the latest edit when an earlier evaluation is still running", async () => {
  const files = new Map<string, string>();
  const writes = vi.spyOn(files, "set");
  const gate = new EventEmitter();
  const firstStarted = once(gate, "started");
  const { card, change } = openCard(files, preferences, async (inputs) => {
    if (inputs.$plan === "plus") {
      const resume = once(gate, "resume");
      gate.emit("started");
      await resume;
    }
    return evaluateOpenUI(preferences, inputs);
  });
  await card.update();
  const done = change(() => card.edit("$plan", "plus", card.document));
  await firstStarted;
  card.edit("$plan", "pro", card.document);
  gate.emit("resume");
  await done;

  expect(card.committed).toEqual({ $plan: "pro" });
  expect(card.document?.root.children[0]).toMatchObject({ fields: [{ control: { value: "pro" } }, { name: "note" }] });
  expect(writes.mock.calls.map(([, record]) => JSON.parse(record).inputs)).toEqual([{ $plan: "pro" }]);
});

it("keeps the last accepted edit on screen and on disk when the next edit is rejected", async () => {
  const files = new Map<string, string>();
  const { card, change } = openCard(files);
  await card.update();
  await change(() => card.edit("$plan", "pro", card.document));
  await change(() => card.edit("$plan", false, card.document), "failed");

  expect(card.notice).toBe("errors.editRejected");
  expect(card.committed).toEqual({ $plan: "pro" });
  expect(card.document?.root.children[0]).toMatchObject({
    fields: [{ name: "plan", control: { value: "pro" } }, { name: "note" }],
  });
  const reopened = openCard(files).card;
  await reopened.update();
  expect(reopened.committed).toEqual({ $plan: "pro" });
});

it("remembers extra inputs across reopening only while the user opts in", async () => {
  const files = new Map<string, string>();
  const { card, change } = openCard(files);
  await card.update();
  await change(() => card.edit("$plan", "pro", card.document));
  await change(() => card.edit(note, "private note", card.document));
  const savedInputs = () => Array.from(files.values(), (text) => JSON.parse(text).inputs);
  expect(savedInputs()).toEqual([{ $plan: "pro" }]);

  await change(() => card.setRemember(true, card.document));
  const reopened = openCard(files);
  await reopened.card.update();
  expect(reopened.card.rememberInputs).toBe(true);
  expect(reopened.card.committed).toEqual({ $plan: "pro", [note]: "private note" });

  await reopened.change(() => reopened.card.setRemember(false, reopened.card.document));
  expect(reopened.card.committed[note]).toBe("private note");
  expect(savedInputs()).toEqual([{ $plan: "pro" }]);
  const afterOptOut = openCard(files).card;
  await afterOptOut.update();
  expect(afterOptOut.rememberInputs).toBe(false);
  expect(afterOptOut.committed).toEqual({ $plan: "pro" });
});

// This is the v1 filename for planCard() at the address above. A new naming scheme must still find it.
const legacyFile =
  "card-f7b1d620709f0a293f93637bf02eed3f744d72a40f98be3c2933796386cd6c16-a3d972210e32289480e80b7e3d76602bff684ce4bf4670f8bc46973fc01b6269.json";
const legacyRecord = {
  version: 1,
  profile: "chat-1",
  address,
  sourceRevision: "289a72cb15a6a13a620f0ed1a671b62a4105268d620688497affebc8e1fc094f",
  inputs: { $plan: "pro" },
};

it("loads a v1 selection and upgrades the original record in place", async () => {
  const files = new Map([[legacyFile, JSON.stringify(legacyRecord)]]);
  const card = openCard(files, planCard()).card;
  await card.update();

  expect(card.phase, card.diagnostic).toBe("ready");
  expect(card.committed).toEqual({ $plan: "pro" });
  expect([...files.keys()]).toEqual([legacyFile]);
  expect(JSON.parse(files.get(legacyFile)!)).toEqual({ ...legacyRecord, version: 2 });
});

it.each([
  ["invalid JSON", "unreadable JSON"],
  ["a different message", JSON.stringify({ ...legacyRecord, address: { ...address, messageId: "other" } })],
  ["a different source revision", JSON.stringify({ ...legacyRecord, sourceRevision: "previous" })],
])("preserves a record with %s until the user explicitly restores the defaults", async (_, original) => {
  const files = new Map([[legacyFile, original]]);
  const { card, change } = openCard(files, planCard());
  await card.update();

  expect(card.phase).toBe("failed");
  expect(card.restoreOffered).toBe(true);
  expect(files.get(legacyFile)).toBe(original);
  await change(() => card.restoreDefaults());
  expect(card.restoreOffered).toBe(false);
  expect(card.committed).toEqual({});
  expect(JSON.parse(files.get(legacyFile)!)).toEqual({ ...legacyRecord, version: 2, inputs: {} });
});
