import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Stream } from "effect";
import { gui, Llm, llm, OpenCodeDriver } from "opencode-drive";

function findRepoRoot(): string {
  if (process.env.OPENCODE_PLUGINS_REPO) {
    return resolve(process.env.OPENCODE_PLUGINS_REPO);
  }
  const cwd = process.cwd();
  if (existsSync(resolve(cwd, "packages/opencode-browser/package.json"))) {
    return cwd;
  }
  const parent = resolve(cwd, "..");
  if (existsSync(resolve(parent, "packages/opencode-browser/package.json"))) {
    return parent;
  }
  throw new Error(`Could not locate opencode-plugins repository root from cwd=${cwd}`);
}

const REPO_ROOT = findRepoRoot();
const DESKTOP_BIN = process.env.OPENCODE_DESKTOP_BIN ?? "/Applications/OpenCode.app/Contents/MacOS/OpenCode";
const CLI_BIN = process.env.OPENCODE_CLI_BIN ?? "/Applications/OpenCode.app/Contents/Resources/opencode-cli";

/**
 * Creates a minimal local plugin wrapper exporting only `.` (without `./gui-experimental`)
 * so headless Rune Desktop does not block boot on an interactive third-party GUI capability modal.
 */
function makeServerOnlyShim(name: string, realEntryPath: string): string {
  const dir = join(tmpdir(), "opencode-browser-e2e-shims", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: `e2e-shim-${name}`, version: "0.0.0", type: "module", exports: { ".": "./index.ts" } }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "index.ts"),
    `export { default } from ${JSON.stringify(pathToFileURL(realEntryPath).href)};\n`,
  );
  return dir;
}

const BROWSER_PLUGIN = resolve(REPO_ROOT, "packages/opencode-browser");
const PSTACK_PLUGIN = makeServerOnlyShim(
  "opencode-pstack",
  resolve(REPO_ROOT, "packages/opencode-pstack/src/index.ts"),
);
const ACP_PLUGIN = makeServerOnlyShim("opencode-acp", resolve(REPO_ROOT, "packages/opencode-acp/src/index.ts"));
const MOCK_ACP_AGENT = resolve(REPO_ROOT, "e2e/mock-acp-agent.mjs");

function parseLeadingJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`E2E assertion failed: ${message}`);
  }
}

function startFixtureServer() {
  return Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ url: string; close: () => Promise<void> }>((resolveServer, reject) => {
          const server = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
              `<!doctype html><html><head><title>E2E Fixture</title></head><body><h1 id="heading">Same URL Page</h1></body></html>`,
            );
          });
          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (!addr || typeof addr === "string") {
              reject(new Error("Failed to bind fixture server"));
              return;
            }
            resolveServer({
              url: `http://127.0.0.1:${addr.port}/page`,
              close: () => new Promise<void>((done) => server.close(() => done())),
            });
          });
        }),
    ),
    (srv) => Effect.promise(() => srv.close()),
  );
}

function firstUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const raw of messages) {
    const msg = raw as { role?: string; content?: unknown } | undefined;
    if (msg?.role === "user") {
      return typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
    }
  }
  return "";
}

function lastToolContent(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string; content?: unknown } | undefined;
    if (msg?.role === "tool") {
      return typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
    }
  }
  return "";
}

function allText(body: Record<string, unknown>): string {
  return JSON.stringify(body.messages ?? []);
}

export default OpenCodeDriver.use(
  {
    opencode: { command: [CLI_BIN] },
    project: {
      name: "browser-e2e",
      files: {
        "README.md": "# Browser E2E\n",
      },
    },
    config: {
      plugins: [BROWSER_PLUGIN, PSTACK_PLUGIN, ACP_PLUGIN],
    },
    hosts: {
      app: gui({
        binary: DESKTOP_BIN,
        open: "manual",
        timeout: 30_000,
        env: { OPENCODE_BROWSER_LIVE_TEST: "1" },
      }),
      llm: llm({ requestTimeout: 120_000, settlementTimeout: 10_000 }),
    },
  },
  ({ act, hosts, opencode, directory, artifacts }) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Reuse the locally installed CEF browser-engine when present so runs are fast and work offline.
        const hostEngineCandidates =
          process.platform === "darwin"
            ? [join(homedir(), "Library", "Application Support", "co.anomaly.opencode", "browser-engine")]
            : [join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "browser-engine")];
        const existingEngine = hostEngineCandidates.find((p) => existsSync(p));
        if (existingEngine) {
          for (const sub of ["co.anomaly.opencode", "rune-opencode"]) {
            const parent = join(artifacts, "hosts", "app", "rune", "data", sub);
            const dst = join(parent, "browser-engine");
            if (!existsSync(dst)) {
              mkdirSync(parent, { recursive: true });
              symlinkSync(existingEngine, dst);
            }
          }
        }
        yield* act({ host: "env", op: "start", args: { host: "app" } });

        const fixture = yield* startFixtureServer();

        const pluginStatus = yield* opencode.plugin.list({});
        for (const expectedId of ["opencode-browser", "opencode-pstack", "opencode-acp"]) {
          const found = pluginStatus.data.find((p) => p.id === expectedId);
          assert(
            found?.state.status === "active",
            `Expected plugin "${expectedId}" to be active, got: ${JSON.stringify(found ?? pluginStatus.data.filter((p) => p.source.type === "local"))}`,
          );
        }

        // Register our local mock ACP agent (supports mcpCapabilities.http = true).
        yield* opencode.rpc.call({
          rpcID: "acp",
          method: "saveAgent",
          location: { directory },
          input: {
            revision: 0,
            create: true,
            agent: {
              id: "e2e-mock-acp",
              name: "E2E Mock ACP",
              command: process.execPath,
              args: [MOCK_ACP_AGENT],
              env: {},
            },
          },
        });

        let rootSessionID = "";
        let rootTurnCount = 0;
        let rootStep = 0;
        let subASessionID = "";
        let subBSessionID = "";
        let tabA = "";
        let tabB2 = "";
        let acpTabID = "";
        let subASawRuneBrowser = false;
        let subBSawRuneBrowser = false;
        let rootSawSubagentTabsNotice = false;
        let rootVisibleTabs: string[] = [];
        let acpReport: Record<string, unknown> | undefined;
        let subAReport: Record<string, unknown> | undefined;
        let subBReport: Record<string, unknown> | undefined;

        const subSteps = new Map<string, number>();

        yield* hosts.llm.serve((request) => {
          const body = (request.body ?? {}) as Record<string, unknown>;
          const firstUser = firstUserText(body);
          const messagesText = allText(body);
          const toolsText = JSON.stringify(body.tools ?? []);
          const lastTool = lastToolContent(body);

          const isSubA = firstUser.includes("SUBAGENT_A_TASK");
          const isSubB = firstUser.includes("SUBAGENT_B_TASK");

          // Route Native Subagent A
          if (isSubA) {
            const n = (subSteps.get("subA") ?? 0) + 1;
            subSteps.set("subA", n);
            if (toolsText.includes("rune_browser_")) {
              subASawRuneBrowser = true;
            }
            if (n === 1) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_subA_browser",
                  name: "execute",
                  input: {
                    code: `const tab = await tools.browser.tabs.open({ url: ${JSON.stringify(fixture.url)} });
const evalRes = await tools.browser.evaluate({ tabID: tab.id, script: "const before = document.title; document.title = 'Subagent A'; ({ before, after: document.title })" });
const shot = await tools.browser.screenshot({ tabID: tab.id });
const listed = await tools.browser.tabs.list({});
let runeBlocked = false;
if (tools.rune && typeof tools.rune.browser_tabs === "function") {
  try { await tools.rune.browser_tabs({}); } catch { runeBlocked = true; }
} else {
  runeBlocked = true;
}
return {
  tabID: tab.id,
  evalValue: evalRes.value,
  shotFiles: shot.files?.length ?? 0,
  visibleTabs: listed.tabs.map((t) => t.id),
  runeBlocked,
};`,
                  },
                }),
                Llm.finish("tool-calls"),
              );
            }
            const toolOut = lastToolContent(body);
            subAReport = parseLeadingJsonObject(toolOut) ?? { raw: toolOut };
            if (typeof subAReport?.tabID === "string") tabA = subAReport.tabID;
            return Stream.make(Llm.text(`SUBAGENT_A_DONE:${JSON.stringify(subAReport)}`));
          }

          // Route Native Subagent B (spawned with readonly: true to prove permission preservation)
          if (isSubB) {
            const n = (subSteps.get("subB") ?? 0) + 1;
            subSteps.set("subB", n);
            if (toolsText.includes("rune_browser_")) {
              subBSawRuneBrowser = true;
            }
            if (n === 1) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_subB_browser",
                  name: "execute",
                  input: {
                    code: `const tab1 = await tools.browser.tabs.open({ url: ${JSON.stringify(fixture.url)} });
const initialTitle = (await tools.browser.evaluate({ tabID: tab1.id, script: "document.title" })).value;
const listedBeforeClose = await tools.browser.tabs.list({});
let crossSiblingBlocked = false;
let crossSiblingError = "";
try {
  await tools.browser.evaluate({ tabID: ${JSON.stringify(tabA)}, script: "document.title" });
} catch (err) {
  crossSiblingBlocked = true;
  crossSiblingError = String(err && err.message ? err.message : err);
}
const afterClose = await tools.browser.tabs.close({ tabID: tab1.id });
const tab2 = await tools.browser.tabs.open({ url: ${JSON.stringify(fixture.url)} });
return {
  tab1: tab1.id,
  tab2: tab2.id,
  initialTitle,
  visibleBeforeClose: listedBeforeClose.tabs.map((t) => t.id),
  crossSiblingBlocked,
  crossSiblingError,
  afterCloseTabs: afterClose.tabs.map((t) => t.id),
  afterCloseFocused: afterClose.focusedTabID,
};`,
                  },
                }),
                Llm.finish("tool-calls"),
              );
            }
            const toolOut = lastToolContent(body);
            subBReport = parseLeadingJsonObject(toolOut) ?? { raw: toolOut };
            if (typeof subBReport?.tab2 === "string") tabB2 = subBReport.tab2;
            return Stream.make(Llm.text(`SUBAGENT_B_DONE:${JSON.stringify(subBReport)}`));
          }

          // Route Root Session
          if (!rootSessionID && typeof body.prompt_cache_key === "string") rootSessionID = body.prompt_cache_key;
          rootStep += 1;

          // Capture child session IDs returned by pstack_delegate tool results
          if (rootStep === 2) {
            try {
              const parsed = JSON.parse(lastTool) as { sessionID?: string };
              if (typeof parsed.sessionID === "string") subASessionID = parsed.sessionID;
            } catch {
              // ignore
            }
          }
          if (rootStep === 3) {
            try {
              const parsed = JSON.parse(lastTool) as { sessionID?: string };
              if (typeof parsed.sessionID === "string") subBSessionID = parsed.sessionID;
            } catch {
              // ignore
            }
          }

          // Capture if Root sees the silent notification instruction entry on subsequent steps
          if (messagesText.includes("opencode-browser.subagent-tabs")) {
            rootSawSubagentTabsNotice = true;
          }

          // Capture ACP completion report when ACP synthetic steering arrives
          const acpMatch = messagesText.match(/ACP_REPORT:(\{.*?"crossSiblingMessage":".*?"\})/);
          if (acpMatch) {
            try {
              acpReport = JSON.parse(acpMatch[1]!.replaceAll('\\"', '"'));
              if (typeof acpReport?.acpTabID === "string") acpTabID = acpReport.acpTabID;
            } catch {
              // Parsed cleanly via session messages below as fallback
            }
          }

          if (rootStep === 1) {
            rootTurnCount += 1;
            return Stream.make(
              Llm.toolCall({
                index: 0,
                id: "call_delegate_a",
                name: "pstack_delegate",
                input: {
                  agent: "general",
                  model: "inherit-parent",
                  background: false,
                  title: "Subagent A Browser",
                  prompt: "SUBAGENT_A_TASK",
                },
              }),
              Llm.finish("tool-calls"),
            );
          }

          if (rootStep === 2) {
            return Stream.make(
              Llm.toolCall({
                index: 0,
                id: "call_delegate_b",
                name: "pstack_delegate",
                input: {
                  agent: "general",
                  model: "inherit-parent",
                  background: false,
                  readonly: true,
                  title: "Subagent B Browser",
                  prompt: `SUBAGENT_B_TASK:${tabA}`,
                },
              }),
              Llm.finish("tool-calls"),
            );
          }

          if (rootStep === 3) {
            return Stream.make(
              Llm.toolCall({
                index: 0,
                id: "call_delegate_acp",
                name: "acp_delegate",
                input: {
                  agent: "e2e-mock-acp",
                  title: "ACP Browser Check",
                  prompt: `ACP_PAYLOAD:${JSON.stringify({ fixtureUrl: fixture.url, forbiddenTabID: tabA })}`,
                },
              }),
              Llm.finish("tool-calls"),
            );
          }

          if (rootStep === 4) {
            return Stream.make(Llm.text("TURN1_WAIT_FOR_ACP"));
          }

          // Turn 2: triggered ONLY when ACP finishes its task (NOT when tabs were opened!)
          if (rootStep === 5) {
            rootTurnCount += 1;
            return Stream.make(
              Llm.toolCall({
                index: 0,
                id: "call_root_list_tabs",
                name: "execute",
                input: {
                  code: `const listed = await tools.browser.tabs.list({});
return { tabs: listed.tabs.map((t) => ({ id: t.id, url: t.url, title: t.title })) };`,
                },
              }),
              Llm.finish("tool-calls"),
            );
          }

          const rootTabsOut = lastToolContent(body);
          try {
            const parsed = JSON.parse(rootTabsOut) as { tabs?: Array<{ id: string }> };
            rootVisibleTabs = (parsed.tabs ?? []).map((t) => t.id);
          } catch {
            rootVisibleTabs = [];
          }
          return Stream.make(Llm.text("ALL_BROWSER_E2E_COMPLETE"));
        });

        // Kick off Turn 1 on real headless Rune Desktop
        yield* hosts.app.submit("RUN_BROWSER_E2E");
        yield* hosts.app.waitFor("ALL_BROWSER_E2E_COMPLETE", { timeout: 60_000 });

        // Fetch authoritative server state for strict assertions
        type BrandedSessionID = Parameters<typeof opencode.session.get>[0]["sessionID"];
        const asSessionID = (id: string) => id as BrandedSessionID;

        assert(rootSessionID.length > 0, "Root session ID should be recorded");
        assert(subASessionID.length > 0, "Subagent A session ID should be recorded");
        assert(subBSessionID.length > 0, "Subagent B session ID should be recorded");

        // Parse ACP report cleanly from root session message text parts
        if (!acpReport) {
          const msgs = yield* opencode.message.list({ sessionID: asSessionID(rootSessionID) });
          const texts: string[] = [];
          const collectTexts = (node: unknown) => {
            if (typeof node === "string") {
              if (node.includes("ACP_REPORT:")) texts.push(node);
              return;
            }
            if (Array.isArray(node)) {
              for (const item of node) collectTexts(item);
              return;
            }
            if (node && typeof node === "object") {
              for (const value of Object.values(node)) collectTexts(value);
            }
          };
          collectTexts(msgs);
          assert(texts.length > 0, `ACP_REPORT not found in root messages: ${JSON.stringify(msgs).slice(-1200)}`);
          const line = texts[texts.length - 1]!;
          const start = line.indexOf("ACP_REPORT:") + "ACP_REPORT:".length;
          // Extract balanced JSON object starting at `start`
          let depth = 0;
          let inStr = false;
          let esc = false;
          let end = -1;
          for (let i = start; i < line.length; i += 1) {
            const ch = line[i]!;
            if (inStr) {
              if (esc) esc = false;
              else if (ch === "\\") esc = true;
              else if (ch === '"') inStr = false;
              continue;
            }
            if (ch === '"') inStr = true;
            else if (ch === "{") depth += 1;
            else if (ch === "}") {
              depth -= 1;
              if (depth === 0) {
                end = i + 1;
                break;
              }
            }
          }
          assert(end > start, `Could not parse ACP_REPORT JSON from: ${line.slice(start, start + 300)}`);
          acpReport = JSON.parse(line.slice(start, end)) as Record<string, unknown>;
          if (typeof acpReport?.acpTabID === "string") acpTabID = acpReport.acpTabID;
        }

        // Verify Subagent A & B session permissions (transparent browser grant + readonly preserved + rune_browser_* denied)
        const subASession = yield* opencode.session.get({ sessionID: asSessionID(subASessionID) });
        const subBSession = yield* opencode.session.get({ sessionID: asSessionID(subBSessionID) });
        const hasRule = (
          perms: ReadonlyArray<{ action: string; resource: string; effect: string }> | undefined,
          action: string,
          resource: string,
          effect: string,
        ) => Boolean(perms?.some((r) => r.action === action && r.resource === resource && r.effect === effect));

        assert(
          hasRule(subASession.permissions, "browser", "*", "allow") &&
            hasRule(subASession.permissions, "skill", "browser", "allow") &&
            hasRule(subASession.permissions, "rune_browser_*", "*", "deny"),
          `Subagent A permissions mismatch: ${JSON.stringify(subASession.permissions)}`,
        );
        assert(
          hasRule(subBSession.permissions, "edit", "*", "deny") &&
            hasRule(subBSession.permissions, "browser", "*", "allow") &&
            hasRule(subBSession.permissions, "rune_browser_*", "*", "deny"),
          `Subagent B should preserve readonly edit:deny alongside browser allow and rune_browser_* deny: ${JSON.stringify(subBSession.permissions)}`,
        );
        assert(
          !subASawRuneBrowser && !subBSawRuneBrowser,
          "Native subagents must never see rune_browser_* in LLM tools",
        );

        // Verify Subagent A (native transparent browser + real CEF screenshot)
        assert(subAReport && typeof subAReport.tabID === "string", `Subagent A failed: ${JSON.stringify(subAReport)}`);
        assert(
          (subAReport.evalValue as any)?.before === "E2E Fixture" &&
            (subAReport.evalValue as any)?.after === "Subagent A",
          `Subagent A evaluate mismatch: ${JSON.stringify(subAReport)}`,
        );
        assert(Number(subAReport.shotFiles) >= 1, `Subagent A screenshot failed: ${JSON.stringify(subAReport)}`);
        assert(
          JSON.stringify(subAReport.visibleTabs) === JSON.stringify([tabA]),
          `Subagent A tabs_list mismatch: ${JSON.stringify(subAReport.visibleTabs)}`,
        );
        assert(subAReport.runeBlocked === true, "Subagent A should have rune.browser_tabs hidden/blocked");

        // Verify Subagent B (same URL distinct tab, sibling isolation, tabs.close filtered)
        assert(
          subBReport && typeof subBReport.tab1 === "string" && typeof subBReport.tab2 === "string",
          `Subagent B failed: ${JSON.stringify(subBReport)}`,
        );
        assert(
          subBReport.tab1 !== tabA && subBReport.tab2 !== tabA,
          "Subagent B must get distinct tabs from A for identical URL",
        );
        assert(
          subBReport.initialTitle === "E2E Fixture",
          `Subagent B reused A's mutated tab! title=${String(subBReport.initialTitle)}`,
        );
        assert(
          JSON.stringify(subBReport.visibleBeforeClose) === JSON.stringify([subBReport.tab1]),
          `Subagent B saw foreign tabs in tabs_list: ${JSON.stringify(subBReport.visibleBeforeClose)}`,
        );
        assert(subBReport.crossSiblingBlocked === true, "Subagent B must be blocked from operating Subagent A's tab");
        assert(
          String(subBReport.crossSiblingError).includes("Tab not found or not owned by this session."),
          `Unexpected cross-sibling error: ${String(subBReport.crossSiblingError)}`,
        );
        assert(
          JSON.stringify(subBReport.afterCloseTabs) === "[]" && subBReport.afterCloseFocused === null,
          `Subagent B tabs.close leaked foreign tabs: ${JSON.stringify(subBReport)}`,
        );

        // Verify ACP Agent C (HTTP MCP 41 tools, normalized schemas, same URL distinct tab, screenshot image block, sibling isolation)
        assert(acpReport !== undefined, "ACP report must be present");
        assert(
          Number(acpReport.toolCount) >= 41,
          `Expected at least 41 MCP browser tools, got ${String(acpReport.toolCount)}`,
        );
        assert(acpReport.hasCoreTools === true, "Missing core browser MCP tools");
        assert(acpReport.schemasNormalized === true, "MCP tool schemas must not contain raw $ref or propertyNames");
        assert(
          typeof acpTabID === "string" && acpTabID !== tabA && acpTabID !== tabB2,
          `ACP tab must be distinct from native subagent tabs: acp=${acpTabID}, A=${tabA}, B2=${tabB2}`,
        );
        assert(
          (acpReport.evalValue as any)?.before === "E2E Fixture" && (acpReport.evalValue as any)?.after === "ACP Tab",
          `ACP evaluate mismatch: ${JSON.stringify(acpReport.evalValue)}`,
        );
        assert(
          acpReport.hasScreenshotImage === true,
          `ACP screenshot missing image block: ${JSON.stringify(acpReport)}`,
        );
        assert(
          JSON.stringify(acpReport.visibleTabs) === JSON.stringify([acpTabID]),
          `ACP tabs_list leaked foreign tabs: ${JSON.stringify(acpReport.visibleTabs)}`,
        );
        assert(
          acpReport.crossSiblingBlocked === true,
          "ACP agent must be blocked from operating native Subagent A's tab",
        );

        // Verify Requirement 2 (Parent visibility: Root sees ALL 3 tabs!)
        assert(
          rootVisibleTabs.includes(tabA) && rootVisibleTabs.includes(tabB2) && rootVisibleTabs.includes(acpTabID),
          `Root must see all subagent tabs (${tabA}, ${tabB2}, ${acpTabID}), saw: ${JSON.stringify(rootVisibleTabs)}`,
        );

        // Verify Requirement 3 (Silent parent notification via instruction entry, zero extra turns)
        const instructions = yield* opencode.session.instructions.entry.list({ sessionID: asSessionID(rootSessionID) });
        const noticeEntry = instructions.find((e) => e.key === "opencode-browser.subagent-tabs");
        assert(
          noticeEntry !== undefined,
          `Missing opencode-browser.subagent-tabs on root: ${JSON.stringify(instructions)}`,
        );
        const noticeText = String(noticeEntry.value ?? "");
        assert(
          noticeText.includes(tabA) && noticeText.includes(tabB2) && noticeText.includes(acpTabID),
          `Root notice missing open subagent tabs: ${noticeText}`,
        );
        assert(
          rootSawSubagentTabsNotice,
          "Root LLM context should include opencode-browser.subagent-tabs on subsequent step",
        );
        assert(rootTurnCount === 2, `Expected exactly 2 root turns (no wake on tab open), got ${rootTurnCount}`);

        yield* Effect.log(
          `E2E PASSED: root=${rootSessionID}, tabA=${tabA}, tabB2=${tabB2}, acpTab=${acpTabID}, mcpTools=${String(acpReport.toolCount)}, rootTabs=${rootVisibleTabs.length}`,
        );
      }),
    ),
);
