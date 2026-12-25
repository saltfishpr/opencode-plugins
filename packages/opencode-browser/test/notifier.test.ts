import { afterEach, describe, expect, it } from "vitest";

import { SUBAGENT_TABS_INSTRUCTION_KEY } from "../src/notifier.js";
import type { BrowserReserveOutput } from "../src/rpc.js";
import { setupPluginHarness } from "./plugin-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("opencode-browser silent parent notifier and storage reconciliation", () => {
  it("writes cumulative multi-tab snapshots, removes entry when empty, propagates across ancestors, and never wakes parent", async () => {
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
    const rootAfterP = h.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY);
    expect(rootAfterP).toContain(tabP);
    expect(rootAfterP).toContain("https://p.example");
    // P is not its own ancestor.
    expect(h.instructions.get("ses_p")?.get(SUBAGENT_TABS_INSTRUCTION_KEY)).toBeUndefined();

    // Opening a tab in grandchild C updates BOTH P and Root with cumulative snapshots.
    const tabC = (
      (await h.callTool("browser_tabs_open", { url: "https://c.example" }, "ses_c")).output as { id: string }
    ).id;
    const pAfterC = h.instructions.get("ses_p")?.get(SUBAGENT_TABS_INSTRUCTION_KEY);
    const rootAfterC = h.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY);

    expect(pAfterC).toContain(tabC);
    expect(pAfterC).not.toContain(tabP);
    expect(rootAfterC).toContain(tabP);
    expect(rootAfterC).toContain(tabC);

    // Navigating updates the snapshot URL/title in ancestors.
    await h.callTool("browser_navigate", { tabID: tabC, url: "https://c-updated.example" }, "ses_c");
    const rootAfterNav = h.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY);
    expect(rootAfterNav).toContain("https://c-updated.example");
    expect(rootAfterNav).not.toContain("https://c.example");

    // Closing C's tab removes P's entry (empty for P) while Root still lists P's tab.
    await h.callTool("browser_tabs_close", { tabID: tabC }, "ses_c");
    expect(h.instructions.get("ses_p")?.has(SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);
    expect(h.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY)).toContain(tabP);
    expect(h.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY)).not.toContain(tabC);

    // Closing P's tab removes Root's entry completely.
    await h.callTool("browser_tabs_close", { tabID: tabP }, "ses_p");
    expect(h.instructions.get("ses_root")?.has(SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);

    // Zero-wake guarantee: session.prompt and session.synthetic are NEVER called.
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("serializes concurrent ancestor notification updates so newer state is never overwritten by stale writes", async () => {
    let putCount = 0;
    const writtenValues: string[] = [];

    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_b", parentID: "ses_root", title: "Sub B" },
      ],
      onInstructionPut: async ({ value }) => {
        const seq = ++putCount;
        // Delay the first write longer than the second; serialization must still keep final state complete.
        await new Promise((r) => setTimeout(r, seq === 1 ? 30 : 2));
        writtenValues.push(value);
      },
    });
    cleanups.push(h.cleanup);

    const [resA, resB] = await Promise.all([
      h.callTool("browser_tabs_open", { url: "https://concurrent-a.example" }, "ses_a"),
      h.callTool("browser_tabs_open", { url: "https://concurrent-b.example" }, "ses_b"),
    ]);
    const tabA = (resA.output as { id: string }).id;
    const tabB = (resB.output as { id: string }).id;

    const finalSnapshot = h.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY);
    expect(finalSnapshot).toContain(tabA);
    expect(finalSnapshot).toContain(tabB);
    expect(writtenValues[writtenValues.length - 1]).toBe(finalSnapshot);
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("clears inherited notification on fork and cleans up storage, reservations, trace lock, and instructions on session.deleted", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_fork", title: "Forked Root" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabA = (
      (await h.callTool("browser_tabs_open", { url: "https://fork.example" }, "ses_a")).output as { id: string }
    ).id;
    await h.callTool("browser_trace_start", { tabID: tabA }, "ses_a");

    // Simulate forked session inheriting the instruction entry.
    const inherited = h.instructions.get("ses_root")!.get(SUBAGENT_TABS_INSTRUCTION_KEY)!;
    h.instructions.set("ses_fork", new Map([[SUBAGENT_TABS_INSTRUCTION_KEY, inherited]]));

    await h.runForkHooks("ses_fork");
    expect(h.instructions.get("ses_fork")?.has(SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);
    // Original root retains its entry.
    expect(h.instructions.get("ses_root")?.has(SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(true);

    // Reserve an ACP delegation under ses_root, then emit session.deleted for ses_root.
    const reserved = await h.callRpc<BrowserReserveOutput>("reserveDelegation", {
      parentSessionID: "ses_root",
      taskId: "task_del",
    });
    expect(reserved.available).toBe(true);
    if (!reserved.available) throw new Error("expected available");

    await h.emitSessionDeleted("ses_root");

    // Storage keys for ses_root are removed.
    expect(h.storageData.size).toBe(0);
    // Notification entry for ses_root is cleared.
    expect(h.instructions.get("ses_root")?.has(SUBAGENT_TABS_INSTRUCTION_KEY)).toBe(false);
    // ACP reservation token is revoked.
    const res = await fetch(reserved.mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: reserved.mcp.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(h.promptCalls).not.toHaveBeenCalled();
    expect(h.syntheticCalls).not.toHaveBeenCalled();
  });

  it("reloads tab ownership from ctx.storage and reconciles tabs closed during a simulated server restart", async () => {
    const sharedStorage = new Map<string, unknown>();

    // First server instance: Sub A opens two tabs, Sub B opens one tab.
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

    // Shut down first server instance (simulating server restart while Desktop stays open).
    await h1.cleanup();
    expect(sharedStorage.size).toBe(3);

    // Second server instance: Desktop still has tabA1 & tabB1, while user manually closed tabA2 during restart.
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

    // Sub A still owns tabA1 and is still isolated from tabB1 after restart.
    await expect(h2.callTool("browser_snapshot", { tabID: tabA1 }, "ses_a")).resolves.toMatchObject({
      output: { tabID: tabA1 },
    });
    await expect(h2.callTool("browser_snapshot", { tabID: tabB1 }, "ses_a")).rejects.toThrow(
      "Tab not found or not owned by this session.",
    );

    // Calling tabs_list reconciles closed tabA2: removes stale storage record & refreshes ancestor notification.
    const listA = (await h2.callTool("browser_tabs_list", {}, "ses_a")).output as { tabs: Array<{ id: string }> };
    expect(listA.tabs.map((t) => t.id)).toEqual([tabA1]);
    expect(sharedStorage.has(`tab/ses_root/${tabA2}`)).toBe(false);
    expect(sharedStorage.has(`tab/ses_root/${tabA1}`)).toBe(true);
    expect(sharedStorage.has(`tab/ses_root/${tabB1}`)).toBe(true);

    const reconciledSnapshot = h2.instructions.get("ses_root")?.get(SUBAGENT_TABS_INSTRUCTION_KEY);
    expect(reconciledSnapshot).toContain(tabA1);
    expect(reconciledSnapshot).toContain(tabB1);
    expect(reconciledSnapshot).not.toContain(tabA2);
    expect(h2.promptCalls).not.toHaveBeenCalled();
    expect(h2.syntheticCalls).not.toHaveBeenCalled();
  });
});
