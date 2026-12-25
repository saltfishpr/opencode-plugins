import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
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

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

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

describe("opencode-browser permission boundaries", () => {
  it("auto-allows edit/external_directory strictly inside active in-flight exportRoot, rejecting traversal, read, and deny overrides", async () => {
    const rootHash = sha256("ses_root");
    const otherHash = sha256("ses_other");
    const observedEffects: Record<string, string> = {};

    const h = await setupPluginHarness({
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
      onScreenshot: async (_input, toolCtx) => {
        const evalCase = async (
          label: string,
          override: Partial<PermissionEvaluation> & Pick<PermissionEvaluation, "action" | "resources">,
        ) => {
          const event: PermissionEvaluation = {
            sessionID: override.sessionID ?? toolCtx.sessionID,
            action: override.action,
            resources: override.resources,
            source: override.source ?? { type: "tool", messageID: toolCtx.messageID, id: toolCtx.id },
            effect: override.effect ?? "ask",
          };
          await h.runPermissionEvaluate(event);
          observedEffects[label] = event.effect;
        };

        // Valid export paths for edit and external_directory (including trailing wildcard).
        await evalCase("validEdit", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/shot.png`],
        });
        await evalCase("validExternalDir", {
          action: "external_directory",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/*`],
        });

        // Must never allow read, even inside export root during active export.
        await evalCase("readInsideExport", {
          action: "read",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/shot.png`],
        });

        // Must never override an explicit deny.
        await evalCase("explicitDeny", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/shot.png`],
          effect: "deny",
        });

        // Path traversal (escaping and internal `..`) must be rejected.
        await evalCase("traversalEscape", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/../../etc/passwd`],
        });
        await evalCase("traversalInternal", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/a/../shot.png`],
        });

        // Outside export root, wrong hash, UNC path, wildcard on edit, wrong call ID, wrong sessionID.
        await evalCase("outsideRoot", {
          action: "edit",
          resources: ["/etc/hosts"],
        });
        await evalCase("wrongHash", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${otherHash}/run1/shot.png`],
        });
        await evalCase("uncPath", {
          action: "edit",
          resources: [`//evil-host/browser-exports/${rootHash}/run1/shot.png`],
        });
        await evalCase("editWildcard", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/*`],
        });
        await evalCase("wrongCallId", {
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/shot.png`],
          source: { type: "tool", messageID: toolCtx.messageID, id: "call_unrelated" as never },
        });
        await evalCase("wrongSessionId", {
          sessionID: "ses_other" as never,
          action: "edit",
          resources: [`/cache/opencode/browser-exports/${rootHash}/run1/shot.png`],
        });

        return { output: { ok: true } };
      },
    });
    cleanups.push(h.cleanup);

    const tabID = ((await h.callTool("browser_tabs_open", {}, "ses_a")).output as { id: string }).id;
    await h.callTool("browser_screenshot", { tabID }, "ses_a");

    expect(observedEffects).toEqual({
      validEdit: "allow",
      validExternalDir: "allow",
      readInsideExport: "ask",
      explicitDeny: "deny",
      traversalEscape: "ask",
      traversalInternal: "ask",
      outsideRoot: "ask",
      wrongHash: "ask",
      uncPath: "ask",
      editWildcard: "ask",
      wrongCallId: "ask",
      wrongSessionId: "ask",
    });

    // After the export finishes, inFlightExports must be cleaned up.
    const afterEvent: PermissionEvaluation = {
      sessionID: "ses_root" as never,
      action: "edit",
      resources: [`/cache/opencode/browser-exports/${rootHash}/run1/shot.png`],
      source: { type: "tool", messageID: "msg_1" as never, id: "call_finished" as never },
      effect: "ask",
    };
    await h.runPermissionEvaluate(afterEvent);
    expect(afterEvent.effect).toBe("ask");
  });

  it("asserts child read/external_directory permissions on native files_upload and files_drop including symlink targets", async () => {
    const workspaceDir = mkdtempSync(path.join(tmpdir(), "opencode-browser-ws-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "opencode-browser-out-"));
    tempDirs.push(workspaceDir, outsideDir);

    const insideFile = path.join(workspaceDir, "doc.txt");
    const secretFile = path.join(outsideDir, "secret.txt");
    const escapeLink = path.join(workspaceDir, "escape.txt");
    writeFileSync(insideFile, "ok");
    writeFileSync(secretFile, "secret");
    symlinkSync(secretFile, escapeLink);

    const realSecret = realpathSync(secretFile);

    const h = await setupPluginHarness({
      directory: workspaceDir,
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
    });
    cleanups.push(h.cleanup);

    const tabID = ((await h.callTool("browser_tabs_open", {}, "ses_a")).output as { id: string }).id;

    // Upload normal workspace file: asserts child's `read` permission with child's sessionID & agent.
    await h.callTool("browser_files_upload", { tabID, paths: ["doc.txt"] }, "ses_a", { agent: "researcher" });
    expect(h.permissionAsserts).toEqual([
      expect.objectContaining({
        sessionID: "ses_a",
        agent: "researcher",
        action: "read",
        resources: ["doc.txt"],
      }),
    ]);

    // Drop symlink pointing outside workspace: asserts lexical read AND physical external_directory + read on target.
    h.permissionAsserts.length = 0;
    await h.callTool("browser_files_drop", { tabID, paths: ["escape.txt"] }, "ses_a", { agent: "researcher" });
    expect(h.permissionAsserts).toEqual([
      expect.objectContaining({
        sessionID: "ses_a",
        agent: "researcher",
        action: "read",
        resources: ["escape.txt"],
      }),
      expect.objectContaining({
        sessionID: "ses_a",
        agent: "researcher",
        action: "external_directory",
        resources: [path.join(path.dirname(realSecret), "*").replaceAll("\\", "/")],
      }),
      expect.objectContaining({
        sessionID: "ses_a",
        agent: "researcher",
        action: "read",
        resources: [realSecret.replaceAll("\\", "/")],
      }),
    ]);

    // Denied permission stops upload before reaching host tool.
    const hDenied = await setupPluginHarness({
      directory: workspaceDir,
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
        { id: "ses_a", parentID: "ses_root", title: "Sub A" },
      ],
      onPermissionAssert: async (input) => {
        if (input.action === "external_directory") {
          throw new Error("permission denied");
        }
      },
    });
    cleanups.push(hDenied.cleanup);
    const tabDenied = ((await hDenied.callTool("browser_tabs_open", {}, "ses_a")).output as { id: string }).id;
    await expect(
      hDenied.callTool("browser_files_upload", { tabID: tabDenied, paths: [secretFile] }, "ses_a"),
    ).rejects.toThrow("permission denied");
  });

  it("enforces strict workspace containment (blocking outside paths and symlink escapes) for ACP files_upload and files_drop", async () => {
    const workspaceDir = mkdtempSync(path.join(tmpdir(), "opencode-browser-acp-ws-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "opencode-browser-acp-out-"));
    tempDirs.push(workspaceDir, outsideDir);

    const insideFile = path.join(workspaceDir, "report.pdf");
    const secretFile = path.join(outsideDir, "secret.pem");
    const symlinkEscape = path.join(workspaceDir, "innocent.pdf");
    writeFileSync(insideFile, "pdf-bytes");
    writeFileSync(secretFile, "private-key");
    symlinkSync(secretFile, symlinkEscape);

    const h = await setupPluginHarness({
      directory: workspaceDir,
      initialSessions: [
        { id: "ses_root", title: "Root", permissions: [{ action: "browser", resource: "*", effect: "allow" }] },
      ],
    });
    cleanups.push(h.cleanup);

    const reserved = await h.callRpc<BrowserReserveOutput>("reserveDelegation", {
      parentSessionID: "ses_root",
      taskId: "acp_perm_task",
      agent: "codex",
    });
    expect(reserved.available).toBe(true);
    if (!reserved.available) throw new Error("expected available");
    await h.callRpc("activateDelegation", { reservationId: reserved.reservationId });
    const token = reserved.mcp.headers[0]!.value.slice("Bearer ".length);

    const opened = await mcpCall(reserved.mcp.url, token, "tabs_open", {});
    const tabID = (opened.result?.structuredContent as { id: string }).id;

    // Valid in-workspace file succeeds.
    const okUpload = await mcpCall(reserved.mcp.url, token, "files_upload", { tabID, paths: ["report.pdf"] });
    expect(okUpload.result?.isError).toBe(false);

    // Relative parent traversal rejected.
    const relEscape = await mcpCall(reserved.mcp.url, token, "files_upload", {
      tabID,
      paths: [path.relative(workspaceDir, secretFile)],
    });
    expect(relEscape.result?.isError).toBe(true);
    expect(relEscape.result?.content[0]?.text).toContain("inside the workspace directory");

    // Absolute outside path rejected.
    const absEscape = await mcpCall(reserved.mcp.url, token, "files_drop", { tabID, paths: [secretFile] });
    expect(absEscape.result?.isError).toBe(true);
    expect(absEscape.result?.content[0]?.text).toContain("inside the workspace directory");

    // Symlink inside workspace pointing outside workspace rejected!
    const symEscape = await mcpCall(reserved.mcp.url, token, "files_upload", { tabID, paths: ["innocent.pdf"] });
    expect(symEscape.result?.isError).toBe(true);
    expect(symEscape.result?.content[0]?.text).toContain("inside the workspace directory");

    // Home-dir `~/...` expansion rejected.
    const homeEscape = await mcpCall(reserved.mcp.url, token, "files_drop", { tabID, paths: ["~/.ssh/id_rsa"] });
    expect(homeEscape.result?.isError).toBe(true);
    expect(homeEscape.result?.content[0]?.text).toContain("inside the workspace directory");
  });
});
