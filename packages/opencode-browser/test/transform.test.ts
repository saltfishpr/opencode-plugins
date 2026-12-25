import { Error as ToolError, type Info as ToolInfo } from "@opencode/plugin/promise/tool";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setupPluginHarness } from "./plugin-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("opencode-browser tool.transform, prompt permissions, and rune_browser_* blocking", () => {
  it("wraps opencode.browser tools in-place while preserving metadata and rebuilds originalTools on reload", async () => {
    let customToolCalls = 0;
    const customNonBrowserTool = {
      id: "read",
      name: "read",
      description: "Read file",
      input: { type: "object", properties: {} },
      options: { permission: "read", codemode: true },
      execute: async () => {
        customToolCalls += 1;
        return { output: { ok: true } };
      },
    } as unknown as ToolInfo & { readonly id: string };

    const h = await setupPluginHarness({
      extraTools: [customNonBrowserTool],
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
      ],
    });
    cleanups.push(h.cleanup);

    const tabsOpen = h.tools.get("browser_tabs_open")!;
    expect(tabsOpen.id).toBe("browser_tabs_open");
    expect(tabsOpen.name).toBe("browser_tabs_open");
    expect(tabsOpen.options?.namespace).toBe("browser");
    expect(tabsOpen.options?.permission).toBe("browser");
    expect(tabsOpen.options?.codemode).toBe(true);

    // Non-browser tools are untouched.
    await h.callTool("read", {}, "ses_root");
    expect(customToolCalls).toBe(1);

    // Reloading tools replaces the captured original execute references cleanly.
    const reloadedExec = vi.fn(async () => ({ output: { connected: true, tabs: [], focusedTabID: null } }));
    h.reloadTools([
      {
        id: "browser_tabs_list",
        name: "browser_tabs_list",
        description: "Reloaded tabs list",
        input: { type: "object", properties: {} },
        options: { namespace: "browser", permission: "browser", codemode: true },
        execute: reloadedExec as unknown as ToolInfo["execute"],
      } as unknown as ToolInfo & { readonly id: string },
    ]);

    await h.callTool("browser_tabs_list", {}, "ses_root");
    expect(reloadedExec).toHaveBeenCalledTimes(1);
  });

  it("passes root calls through transparently without swallowing or rewrapping thrown errors", async () => {
    class CustomDeclinedError extends Error {
      readonly code = "permission_declined";
      constructor() {
        super("user declined");
      }
    }
    const thrown = new CustomDeclinedError();
    const rootSeenCtx: unknown[] = [];

    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
      ],
      onNavigate: async (_input, toolCtx) => {
        rootSeenCtx.push(toolCtx);
        throw thrown;
      },
    });
    cleanups.push(h.cleanup);

    const caught = await h
      .callTool("browser_navigate", { tabID: "tab_any", url: "https://example.com" }, "ses_root", {
        id: "call_orig_123",
        agent: "build",
      })
      .catch((err: unknown) => err);

    // Exact same error object instance (not wrapped into ToolError or new Error).
    expect(caught).toBe(thrown);
    expect((rootSeenCtx[0] as { id: string }).id).toBe("call_orig_123");
  });

  it("grants browser + skill:browser on child prompt when root is attached, preserves readonly, and denies rune_browser_*", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        {
          id: "ses_readonly",
          parentID: "ses_root",
          title: "Readonly Sub",
          permissions: [{ action: "edit", resource: "*", effect: "deny" }],
        },
        {
          id: "ses_explicit_deny",
          parentID: "ses_root",
          title: "No Browser Sub",
          permissions: [{ action: "browser", resource: "*", effect: "deny" }],
        },
      ],
    });
    cleanups.push(h.cleanup);

    await h.runPromptHooks("ses_readonly");
    expect(h.sessions.get("ses_readonly")?.permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "browser", resource: "*", effect: "allow" },
      { action: "skill", resource: "browser", effect: "allow" },
      { action: "rune_browser_*", resource: "*", effect: "deny" },
    ]);

    // Calling prompt hook again is idempotent (no duplicate rules).
    await h.runPromptHooks("ses_readonly");
    expect(h.sessions.get("ses_readonly")?.permissions).toHaveLength(4);

    // Explicit browser: deny on a subagent is respected; rune_browser_* is still denied.
    await h.runPromptHooks("ses_explicit_deny");
    expect(h.sessions.get("ses_explicit_deny")?.permissions).toEqual([
      { action: "browser", resource: "*", effect: "deny" },
      { action: "rune_browser_*", resource: "*", effect: "deny" },
    ]);

    // Root session permissions are never modified by prompt hook.
    await h.runPromptHooks("ses_root");
    expect(h.sessions.get("ses_root")?.permissions).toEqual([{ action: "browser", resource: "*", effect: "allow" }]);
  });

  it("does not grant browser when root is unattached (no grant or connected: false), while still denying rune_browser_*", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root_no_grant", title: "Root No Grant", permissions: [] },
        { id: "ses_child_1", parentID: "ses_root_no_grant", title: "Child 1" },
        {
          id: "ses_root_disconnected",
          title: "Root Disconnected",
          permissions: [{ action: "browser", resource: "*", effect: "allow" }],
        },
        { id: "ses_child_2", parentID: "ses_root_disconnected", title: "Child 2" },
      ],
      connected: false,
    });
    cleanups.push(h.cleanup);

    await h.runPromptHooks("ses_child_1");
    expect(h.sessions.get("ses_child_1")?.permissions).toEqual([
      { action: "rune_browser_*", resource: "*", effect: "deny" },
    ]);

    await h.runPromptHooks("ses_child_2");
    expect(h.sessions.get("ses_child_2")?.permissions).toEqual([
      { action: "rune_browser_*", resource: "*", effect: "deny" },
    ]);
  });

  it("blocks rune_browser_* on child sessions in execute.before while allowing root and non-browser rune tools", async () => {
    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_child", parentID: "ses_root", title: "Child" },
      ],
    });
    cleanups.push(h.cleanup);

    // Child calling rune_browser_* is blocked with ToolError.
    await expect(h.runExecuteBeforeHooks("rune_browser_tabs_open", "ses_child")).rejects.toBeInstanceOf(ToolError);
    await expect(h.runExecuteBeforeHooks("rune_browser_snapshot", "ses_child")).rejects.toThrow(
      /Legacy rune_browser_\* tools are disabled/,
    );

    // Child calling non-browser rune tools is allowed.
    await expect(h.runExecuteBeforeHooks("rune_open_file", "ses_child")).resolves.toBeUndefined();
    await expect(h.runExecuteBeforeHooks("rune_open_diff", "ses_child")).resolves.toBeUndefined();
    await expect(h.runExecuteBeforeHooks("rune_open_terminal", "ses_child")).resolves.toBeUndefined();

    // Root session calling rune_browser_* is not blocked by this plugin.
    await expect(h.runExecuteBeforeHooks("rune_browser_tabs_open", "ses_root")).resolves.toBeUndefined();
  });
});
