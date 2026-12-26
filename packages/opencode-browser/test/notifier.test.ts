import { afterEach, describe, expect, it } from "vitest";

import { BrowserNotifier, LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY, subagentTabNotificationId } from "../src/notifier.js";
import type { BrowserReserveOutput } from "../src/rpc.js";
import type { StoredTabRecord } from "../src/store.js";
import { setupPluginHarness } from "./plugin-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeStoredTab(overrides: Partial<StoredTabRecord> = {}): StoredTabRecord {
  return {
    tabID: "tab_x",
    ownerId: "native:ses_c",
    kind: "native",
    ownerLabel: "Child C",
    parentSessionID: "ses_p",
    rootSessionID: "ses_root",
    ancestorOwnerIds: ["native:ses_p", "native:ses_root"],
    ancestorSessionIds: ["ses_p", "ses_root"],
    url: "https://x.example",
    title: "Title X",
    openedAt: Date.UTC(2026, 0, 1, 1, 2, 3),
    updatedAt: Date.UTC(2026, 0, 1, 1, 2, 3),
    ...overrides,
  };
}

describe("opencode-browser subagent tab notifications", () => {
  it("queues one notice per affected ancestor on new tabs, delivers on the next step, and never writes instructions or wakes sessions", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_p", parentID: "ses_root", title: "Parent P" },
        { id: "ses_c", parentID: "ses_p", title: "Child C" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabP = (
      (await h.callTool("browser_tabs_open", { url: "https://p.example" }, "ses_p")).output as { id: string }
    ).id;

    // P is not its own ancestor; only Root is affected and the notice waits for a natural step.
    expect(await h.runStepHooks("ses_p")).toEqual([]);
    const rootAfterP = await h.runStepHooks("ses_root");
    expect(rootAfterP).toHaveLength(1);
    expect(rootAfterP[0]!.text).toContain("do not take over or drive subagent tabs");
    expect(rootAfterP[0]!.text).toContain(tabP);
    expect(rootAfterP[0]!.text).toContain("https://p.example");
    expect(rootAfterP[0]!.text).toContain("Title for https://p.example");
    expect(rootAfterP[0]!.text).toContain("Parent P");
    expect(rootAfterP[0]!.text).toContain("native:ses_p");
    expect(rootAfterP[0]!.metadata).toMatchObject({
      source: "opencode-browser",
      type: "subagent-tab-opened",
      id: subagentTabNotificationId("ses_root", tabP),
      tabID: tabP,
      ownerId: "native:ses_p",
      ownerLabel: 'ses_p ("Parent P")',
      ownerKind: "native",
      ancestorSessionID: "ses_root",
      url: "https://p.example",
      title: "Title for https://p.example",
    });
    // Delivered once: the next natural step has no pending notice.
    expect(await h.runStepHooks("ses_root")).toEqual([]);

    // Opening a tab in grandchild C notifies BOTH P and Root once each, with C's URL/title.
    const tabC = (
      (await h.callTool("browser_tabs_open", { url: "https://c.example" }, "ses_c")).output as { id: string }
    ).id;
    const pAfterC = await h.runStepHooks("ses_p");
    expect(pAfterC).toHaveLength(1);
    expect(pAfterC[0]!.text).toContain(tabC);
    expect(pAfterC[0]!.text).not.toContain(tabP);
    expect(pAfterC[0]!.metadata).toMatchObject({
      id: subagentTabNotificationId("ses_p", tabC),
      tabID: tabC,
      ownerId: "native:ses_c",
      ancestorSessionID: "ses_p",
      url: "https://c.example",
    });
    expect(await h.runStepHooks("ses_p")).toEqual([]);

    const rootAfterC = await h.runStepHooks("ses_root");
    expect(rootAfterC).toHaveLength(1);
    expect(rootAfterC[0]!.text).toContain(tabC);
    expect(rootAfterC[0]!.metadata).toMatchObject({
      id: subagentTabNotificationId("ses_root", tabC),
      tabID: tabC,
      ancestorSessionID: "ses_root",
      url: "https://c.example",
    });
    expect(await h.runStepHooks("ses_root")).toEqual([]);

    // Blank-tab open without an initial navigation also notifies once with about:blank.
    const blank = (await h.callTool("browser_tabs_open", {}, "ses_p")).output as { id: string; url: string };
    expect(blank.url).toBe("about:blank");
    const rootAfterBlank = await h.runStepHooks("ses_root");
    expect(rootAfterBlank).toHaveLength(1);
    expect(rootAfterBlank[0]!.text).toContain(blank.id);
    expect(rootAfterBlank[0]!.text).toContain("about:blank");

    expect(h.instructions.size).toBe(0);
    expect(h.instructionCalls).toEqual([]);
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("does not add notifications on navigation, close, or tabs_list reconciliation", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabA = (
      (await h.callTool("browser_tabs_open", { url: "https://a.example" }, "ses_a")).output as { id: string }
    ).id;
    const tabB = (
      (await h.callTool("browser_tabs_open", { url: "https://b.example" }, "ses_a")).output as { id: string }
    ).id;
    const initialRootMessages = await h.runStepHooks("ses_root");
    expect(initialRootMessages).toHaveLength(2);
    expect(initialRootMessages.map((message) => message.metadata?.tabID)).toEqual([tabA, tabB]);

    // Navigation only updates stored URL/title; it does not queue another notice.
    await h.callTool("browser_navigate", { tabID: tabA, url: "https://a-updated.example" }, "ses_a");
    expect(await h.runStepHooks("ses_root")).toEqual([]);

    // Reconciliation removes a desktop-closed tab from storage without notifying.
    h.desktopTabs.delete(tabB);
    const listed = (await h.callTool("browser_tabs_list", {}, "ses_a")).output as { tabs: Array<{ id: string }> };
    expect(listed.tabs.map((tab) => tab.id)).toEqual([tabA]);
    expect(h.storageData.has(`tab/ses_root/${tabB}`)).toBe(false);
    expect(await h.runStepHooks("ses_root")).toEqual([]);

    // Closing a tab also does not notify or rewrite instructions.
    await h.callTool("browser_tabs_close", { tabID: tabA }, "ses_a");
    expect(await h.runStepHooks("ses_root")).toEqual([]);

    expect(h.instructions.size).toBe(0);
    expect(h.instructionCalls).toEqual([]);
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("derives deterministic notification IDs and deduplicates repeated deliveries for the same ancestor and tab", () => {
    const notifier = new BrowserNotifier();
    const tabX = makeStoredTab({ ancestorSessionIds: ["ses_p", "ses_root", "ses_p"] });
    const tabY = makeStoredTab({ tabID: "tab_y", url: "https://y.example", title: "Title Y" });

    // Duplicate queue attempts for the same ancestor/tab collapse before delivery.
    notifier.notifySubagentTabOpened(tabX);
    notifier.notifySubagentTabOpened(tabX);
    notifier.notifySubagentTabOpened(tabY);

    const rootMessages: Array<{ text: string; metadata?: Record<string, unknown> }> = [];
    notifier.appendStepMessages("ses_root", rootMessages);
    expect(rootMessages).toHaveLength(2);
    expect(rootMessages.map((message) => message.metadata?.id)).toEqual([
      subagentTabNotificationId("ses_root", "tab_x"),
      subagentTabNotificationId("ses_root", "tab_y"),
    ]);
    expect(rootMessages[0]!.metadata).toMatchObject({
      source: "opencode-browser",
      id: subagentTabNotificationId("ses_root", "tab_x"),
      tabID: "tab_x",
      ownerId: "native:ses_c",
      ownerLabel: "Child C",
      ownerKind: "native",
      ancestorSessionID: "ses_root",
      url: "https://x.example",
      title: "Title X",
    });

    const pMessages: Array<{ text: string; metadata?: Record<string, unknown> }> = [];
    notifier.appendStepMessages("ses_p", pMessages);
    expect(pMessages).toHaveLength(2);
    expect(pMessages[0]!.metadata).toMatchObject({
      id: subagentTabNotificationId("ses_p", "tab_x"),
      ancestorSessionID: "ses_p",
      tabID: "tab_x",
    });
    expect(pMessages[0]!.metadata?.id).not.toBe(rootMessages[0]!.metadata?.id);

    // Once delivered, the same ancestor/tab is not emitted again even if notified again.
    notifier.notifySubagentTabOpened(tabX);
    const rootAgain: Array<{ text: string; metadata?: Record<string, unknown> }> = [];
    notifier.appendStepMessages("ses_root", rootAgain);
    expect(rootAgain).toEqual([]);
  });

  it("removes legacy instruction entries once on prompt and on fork without writing replacements", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_fork", title: "Forked Root" },
      ],
    });
    cleanups.push(h.cleanup);

    const legacyValue = "Legacy cumulative subagent tab snapshot";
    h.instructions.set("ses_root", new Map([[LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY, legacyValue]]));
    h.instructions.set("ses_fork", new Map([[LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY, legacyValue]]));

    await h.runForkHooks("ses_fork");
    expect(h.instructions.get("ses_fork")?.has(LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);
    // The original session keeps its legacy entry until its own prompt cleanup.
    expect(h.instructions.get("ses_root")?.get(LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(legacyValue);

    await h.runPromptHooks("ses_root");
    expect(h.instructions.get("ses_root")?.has(LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);
    const removeCalls = h.instructionCalls.filter(
      (call) => call.op === "remove" && call.key === LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY,
    );
    expect(removeCalls).toHaveLength(2);

    // Repeated prompts do not issue more legacy removals or write any new entry.
    await h.runPromptHooks("ses_root");
    expect(
      h.instructionCalls.filter((call) => call.op === "remove" && call.key === LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY),
    ).toHaveLength(2);
    expect(h.instructionCalls.filter((call) => call.op === "put")).toEqual([]);
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("clears pending notices, legacy entries, storage, reservations, and trace lock on session.deleted", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabA = (
      (await h.callTool("browser_tabs_open", { url: "https://delete.example" }, "ses_a")).output as { id: string }
    ).id;
    await h.callTool("browser_trace_start", { tabID: tabA }, "ses_a");
    h.instructions.set("ses_root", new Map([[LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY, "Legacy snapshot"]]));

    const reserved = await h.callRpc<BrowserReserveOutput>("reserveDelegation", {
      parentSessionID: "ses_root",
      taskId: "task_del",
    });
    expect(reserved.available).toBe(true);
    if (!reserved.available) throw new Error("expected available");

    await h.emitSessionDeleted("ses_root");

    expect(h.storageData.size).toBe(0);
    expect(h.instructions.get("ses_root")?.has(LEGACY_SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);
    expect(await h.runStepHooks("ses_root")).toEqual([]);
    const res = await fetch(reserved.mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: reserved.mcp.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(h.instructionCalls.filter((call) => call.op === "put")).toEqual([]);
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("reloads tab ownership from ctx.storage and reconciles without queueing new notifications", async () => {
    const sharedStorage = new Map<string, unknown>();

    const h1 = await setupPluginHarness({
      sharedStorage,
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_b", parentID: "ses_root", title: "Sub B" },
      ],
    });
    const tabA1 = (
      (await h1.callTool("browser_tabs_open", { url: "https://a1.example" }, "ses_a")).output as { id: string }
    ).id;
    const tabA2 = (
      (await h1.callTool("browser_tabs_open", { url: "https://a2.example" }, "ses_a")).output as { id: string }
    ).id;
    const tabB1 = (
      (await h1.callTool("browser_tabs_open", { url: "https://b1.example" }, "ses_b")).output as { id: string }
    ).id;

    await h1.cleanup();
    expect(sharedStorage.size).toBe(3);

    const h2 = await setupPluginHarness({
      sharedStorage,
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_b", parentID: "ses_root", title: "Sub B" },
      ],
      initialTabs: [
        { id: tabA1, url: "https://a1.example", title: "A1" },
        { id: tabB1, url: "https://b1.example", title: "B1" },
      ],
    });
    cleanups.push(h2.cleanup);

    await expect(h2.callTool("browser_snapshot", { tabID: tabA1 }, "ses_a")).resolves.toMatchObject({
      output: { tabID: tabA1 },
    });
    await expect(h2.callTool("browser_snapshot", { tabID: tabB1 }, "ses_a")).rejects.toThrow(
      "Tab not found or not owned by this session.",
    );

    const listA = (await h2.callTool("browser_tabs_list", {}, "ses_a")).output as { tabs: Array<{ id: string }> };
    expect(listA.tabs.map((tab) => tab.id)).toEqual([tabA1]);
    expect(sharedStorage.has(`tab/ses_root/${tabA2}`)).toBe(false);
    expect(sharedStorage.has(`tab/ses_root/${tabA1}`)).toBe(true);
    expect(sharedStorage.has(`tab/ses_root/${tabB1}`)).toBe(true);

    // Reconciliation after reload does not queue notifications for existing tabs.
    expect(await h2.runStepHooks("ses_root")).toEqual([]);
    expect(h2.instructions.size).toBe(0);
    expect(h2.instructionCalls).toEqual([]);
    expect(h2.promptCalls).not.toHaveBeenCalled();
    expect(h2.syntheticCalls).not.toHaveBeenCalled();
  });
});
