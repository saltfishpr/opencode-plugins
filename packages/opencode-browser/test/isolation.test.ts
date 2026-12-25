import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { afterEach, describe, expect, it } from "vitest";

import type { BrowserReserveOutput } from "../src/rpc.js";
import { setupPluginHarness } from "./plugin-harness.js";

const cleanups: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function mcpCall(url: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return (await res.json()) as {
    result?: { isError: boolean; structuredContent?: unknown; content: Array<{ type: string; text?: string }> };
    error?: { code: number; message: string };
  };
}

describe("opencode-browser tab isolation", () => {
  it("gives distinct tabs on same-URL double open and rejects sibling cross-access uniformly", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_b", parentID: "ses_root", title: "Sub B" },
      ],
      initialTabs: [{ id: "tab_root", url: "https://example.com", title: "Root Tab" }],
    });
    cleanups.push(h.cleanup);

    // Even though root already has https://example.com open, Sub A and Sub B each get distinct tabs.
    const openA = await h.callTool("browser_tabs_open", { url: "https://example.com" }, "ses_a");
    const openB = await h.callTool("browser_tabs_open", { url: "https://example.com" }, "ses_b");

    const tabA = (openA.output as { id: string; url: string }).id;
    const tabB = (openB.output as { id: string; url: string }).id;

    expect(tabA).not.toBe("tab_root");
    expect(tabB).not.toBe("tab_root");
    expect(tabA).not.toBe(tabB);
    expect(h.getFocusedTabID()).toBe("tab_root");

    // ACP sibling also gets a distinct tab for the exact same URL.
    const reserved = await h.callRpc<BrowserReserveOutput>("reserveDelegation", {
      parentSessionID: "ses_root",
      taskId: "task_acp_1",
      agent: "codex",
      title: "ACP Task",
    });
    expect(reserved.available).toBe(true);
    if (!reserved.available) throw new Error("expected available");
    await h.callRpc("activateDelegation", { reservationId: reserved.reservationId, acpSessionID: "acp_1" });
    const acpToken = reserved.mcp.headers[0]!.value.slice("Bearer ".length);

    const openAcp = await mcpCall(reserved.mcp.url, acpToken, "tabs_open", { url: "https://example.com" });
    expect(openAcp.result?.isError).toBe(false);
    const tabAcp = (openAcp.result?.structuredContent as { id: string }).id;
    expect(new Set(["tab_root", tabA, tabB, tabAcp]).size).toBe(4);

    // Sibling cross-access & non-existent tab ID produce identical uniform error (no existence leak).
    const crossErr = await h.callTool("browser_snapshot", { tabID: tabB }, "ses_a").catch((e: unknown) => e);
    const missingErr = await h
      .callTool("browser_snapshot", { tabID: "tab_nonexistent" }, "ses_a")
      .catch((e: unknown) => e);
    const rootTabErr = await h.callTool("browser_snapshot", { tabID: "tab_root" }, "ses_a").catch((e: unknown) => e);

    expect(crossErr).toBeInstanceOf(ToolError);
    expect(missingErr).toBeInstanceOf(ToolError);
    expect(rootTabErr).toBeInstanceOf(ToolError);
    expect((crossErr as Error).message).toBe("Tab not found or not owned by this session.");
    expect((missingErr as Error).message).toBe("Tab not found or not owned by this session.");
    expect((rootTabErr as Error).message).toBe("Tab not found or not owned by this session.");

    // ACP sibling cannot read native sibling's tab either.
    const acpCross = await mcpCall(reserved.mcp.url, acpToken, "snapshot", { tabID: tabA });
    expect(acpCross.result?.isError).toBe(true);
    expect(acpCross.result?.content[0]?.text).toContain("Tab not found or not owned by this session.");
  });

  it("filters tabs_list and tabs_close with focusedTabID strictly null when hidden and strips unfiltered content", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_b", parentID: "ses_root", title: "Sub B" },
      ],
      initialTabs: [{ id: "tab_root", url: "https://root.local", title: "Root" }],
    });
    cleanups.push(h.cleanup);

    const a1 = (await h.callTool("browser_tabs_open", { url: "https://a1.local" }, "ses_a")).output as { id: string };
    const a2 = (await h.callTool("browser_tabs_open", { url: "https://a2.local" }, "ses_a")).output as { id: string };
    const b1 = (await h.callTool("browser_tabs_open", { url: "https://b1.local" }, "ses_b")).output as { id: string };

    // Focus is on tab_root (invisible to ses_a).
    h.setFocusedTabID("tab_root");
    const listA = await h.callTool("browser_tabs_list", {}, "ses_a");
    const stateA = listA.output as { tabs: Array<{ id: string }>; focusedTabID: string | null };
    expect(stateA.tabs.map((t) => t.id)).toEqual([a1.id, a2.id]);
    expect(stateA.focusedTabID).toBeNull();
    expect(listA.content).toBeUndefined();

    // Focus on a2 (visible to ses_a, invisible to ses_b).
    h.setFocusedTabID(a2.id);
    const listAFocused = (await h.callTool("browser_tabs_list", {}, "ses_a")).output as {
      tabs: Array<{ id: string }>;
      focusedTabID: string | null;
    };
    expect(listAFocused.focusedTabID).toBe(a2.id);

    const listB = (await h.callTool("browser_tabs_list", {}, "ses_b")).output as {
      tabs: Array<{ id: string }>;
      focusedTabID: string | null;
    };
    expect(listB.tabs.map((t) => t.id)).toEqual([b1.id]);
    expect(listB.focusedTabID).toBeNull();

    // tabs_close also filters returned Browser.State and strips unfiltered content.
    h.setFocusedTabID("tab_root");
    const closeA1 = await h.callTool("browser_tabs_close", { tabID: a1.id }, "ses_a");
    const afterClose = closeA1.output as { tabs: Array<{ id: string }>; focusedTabID: string | null };
    expect(afterClose.tabs.map((t) => t.id)).toEqual([a2.id]);
    expect(afterClose.focusedTabID).toBeNull();
    expect(closeA1.content).toBeUndefined();

    // Closing sibling's tab is rejected.
    await expect(h.callTool("browser_tabs_close", { tabID: b1.id }, "ses_a")).rejects.toThrow(
      "Tab not found or not owned by this session.",
    );
  });

  it("enforces nested ancestor visibility (Root -> P -> C) while isolating siblings", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_p", parentID: "ses_root", title: "Parent P" },
        { id: "ses_c1", parentID: "ses_p", title: "Child C1" },
        { id: "ses_c2", parentID: "ses_p", title: "Child C2" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabP = ((await h.callTool("browser_tabs_open", { url: "https://p.local" }, "ses_p")).output as { id: string })
      .id;
    const tabC1 = (
      (await h.callTool("browser_tabs_open", { url: "https://c1.local" }, "ses_c1")).output as { id: string }
    ).id;
    const tabC2 = (
      (await h.callTool("browser_tabs_open", { url: "https://c2.local" }, "ses_c2")).output as { id: string }
    ).id;

    // C1 sees only C1's tab; cannot access P's or C2's tabs.
    const listC1 = (await h.callTool("browser_tabs_list", {}, "ses_c1")).output as { tabs: Array<{ id: string }> };
    expect(listC1.tabs.map((t) => t.id)).toEqual([tabC1]);
    await expect(h.callTool("browser_snapshot", { tabID: tabP }, "ses_c1")).rejects.toThrow(
      "Tab not found or not owned by this session.",
    );
    await expect(h.callTool("browser_snapshot", { tabID: tabC2 }, "ses_c1")).rejects.toThrow(
      "Tab not found or not owned by this session.",
    );

    // P sees P, C1, and C2, and can inspect C1's tab.
    const listP = (await h.callTool("browser_tabs_list", {}, "ses_p")).output as { tabs: Array<{ id: string }> };
    expect(new Set(listP.tabs.map((t) => t.id))).toEqual(new Set([tabP, tabC1, tabC2]));
    const snapFromP = await h.callTool("browser_snapshot", { tabID: tabC1 }, "ses_p");
    expect((snapFromP.output as { tabID: string }).tabID).toBe(tabC1);

    // Root sees everything transparently.
    const listRoot = (await h.callTool("browser_tabs_list", {}, "ses_root")).output as { tabs: Array<{ id: string }> };
    expect(new Set(listRoot.tabs.map((t) => t.id))).toEqual(new Set([tabP, tabC1, tabC2]));
  });

  it("rolls back the blank tab and storage record when navigate fails (even on abort)", async () => {
    let closeReceivedAbortedSignal = false;
    let closedTabIds: string[] = [];
    const abortController = new AbortController();

    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
      onNavigate: async () => {
        abortController.abort();
        throw new ToolError({ message: "ERR_NAME_NOT_RESOLVED" });
      },
      onTabsClose: async (input, toolCtx) => {
        if (toolCtx.signal.aborted) {
          closeReceivedAbortedSignal = true;
          throw new Error("rollback aborted");
        }
        closedTabIds.push(String(input.tabID));
        h.desktopTabs.delete(String(input.tabID));
        return { output: { connected: true, tabs: Array.from(h.desktopTabs.values()), focusedTabID: null } };
      },
    });
    cleanups.push(h.cleanup);

    await expect(
      h.callTool("browser_tabs_open", { url: "https://does-not-exist.invalid" }, "ses_a", {
        signal: abortController.signal,
      }),
    ).rejects.toThrow("ERR_NAME_NOT_RESOLVED");

    expect(closeReceivedAbortedSignal).toBe(false);
    expect(closedTabIds).toHaveLength(1);
    expect(h.desktopTabs.size).toBe(0);
    expect(h.storageData.size).toBe(0);
  });

  it("rejects non-HTML path, file:, and workspace: URLs before opening any tab, while allowing HTML files", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opencode-browser-iso-"));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, "index.html"), "<h1>hello</h1>");
    writeFileSync(path.join(dir, "README.md"), "# readme");
    writeFileSync(path.join(dir, ".html"), "dotfile");

    const h = await setupPluginHarness({
      directory: dir,
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
    });
    cleanups.push(h.cleanup);

    await expect(h.callTool("browser_tabs_open", { path: "README.md" }, "ses_a")).rejects.toThrow(/HTML/i);
    await expect(h.callTool("browser_tabs_open", { path: ".html" }, "ses_a")).rejects.toThrow(/HTML/i);
    await expect(
      h.callTool("browser_tabs_open", { url: `file://${path.join(dir, "README.md")}` }, "ses_a"),
    ).rejects.toThrow(/HTML/i);
    await expect(h.callTool("browser_tabs_open", { url: "workspace://ses_root/README.md" }, "ses_a")).rejects.toThrow(
      /HTML/i,
    );
    await expect(h.callTool("browser_tabs_open", { url: "workspace://ses_other/index.html" }, "ses_a")).rejects.toThrow(
      /workspace/i,
    );
    await expect(h.callTool("browser_tabs_open", { url: "file://remote.host/index.html" }, "ses_a")).rejects.toThrow(
      /Remote file/i,
    );
    expect(h.desktopTabs.size).toBe(0);

    // Valid HTML workspace file succeeds via blank-tab + navigate.
    const opened = await h.callTool("browser_tabs_open", { path: "index.html" }, "ses_a");
    const tabID = (opened.output as { id: string }).id;
    expect(h.desktopTabs.size).toBe(1);

    // Non-HTML navigate on existing tab is also rejected.
    await expect(h.callTool("browser_navigate", { tabID, path: "README.md" }, "ses_a")).rejects.toThrow(/HTML/i);
  });

  it("caps concurrent screenshots at 2 and releases queued permits cleanly on abort", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];

    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
      onScreenshot: async (input) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => resolvers.push(resolve));
        inFlight -= 1;
        return { output: { tabID: String(input.tabID) } };
      },
    });
    cleanups.push(h.cleanup);

    const tabID = ((await h.callTool("browser_tabs_open", {}, "ses_a")).output as { id: string }).id;

    const abortThird = new AbortController();
    const p1 = h.callTool("browser_screenshot", { tabID }, "ses_a");
    const p2 = h.callTool("browser_screenshot", { tabID }, "ses_a");
    const p3 = h.callTool("browser_screenshot", { tabID }, "ses_a", { signal: abortThird.signal });
    const p4 = h.callTool("browser_screenshot", { tabID }, "ses_a");

    await new Promise((r) => setTimeout(r, 10));
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);

    // Abort p3 while queued — must reject immediately without leaking a permit.
    abortThird.abort();
    await expect(p3).rejects.toThrow(/cancelled/i);

    // Complete first two, letting p4 run.
    resolvers.shift()!();
    resolvers.shift()!();
    await Promise.all([p1, p2]);
    await new Promise((r) => setTimeout(r, 10));
    expect(inFlight).toBe(1);
    expect(maxInFlight).toBe(2);

    resolvers.shift()!();
    await p4;
    expect(inFlight).toBe(0);
  });

  it("rejects conflicting sibling trace_start and releases lock on trace_stop or tab close", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
        { id: "ses_b", parentID: "ses_root", title: "Sub B" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabA = ((await h.callTool("browser_tabs_open", {}, "ses_a")).output as { id: string }).id;
    const tabB = ((await h.callTool("browser_tabs_open", {}, "ses_b")).output as { id: string }).id;

    await h.callTool("browser_trace_start", { tabID: tabA }, "ses_a");
    await expect(h.callTool("browser_trace_start", { tabID: tabB }, "ses_b")).rejects.toThrow(
      /Another browser performance trace is currently active/,
    );

    // Stopping trace releases the lock for sibling B.
    await h.callTool("browser_trace_stop", { tabID: tabA }, "ses_a");
    await h.callTool("browser_trace_start", { tabID: tabB }, "ses_b");

    // Closing tab B also releases the lock for sibling A.
    await h.callTool("browser_tabs_close", { tabID: tabB }, "ses_b");
    await expect(h.callTool("browser_trace_start", { tabID: tabA }, "ses_a")).resolves.toBeDefined();
  });
});
