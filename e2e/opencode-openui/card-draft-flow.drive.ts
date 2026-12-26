import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, llm, OpenCodeDriver } from "opencode-drive";

import { guiWithPlugins } from "../support/desktop-gui.js";
import { assert, CLI_BIN, makeServerOnlyShim, REPO_ROOT } from "../support/workspace.js";

const OPENUI_SERVER_PLUGIN = makeServerOnlyShim(
  "opencode-openui",
  resolve(REPO_ROOT, "packages/opencode-openui/src/index.ts"),
);

const SCREENSHOT_DIR = process.env.OPENCODE_E2E_SCREENSHOT_DIR;

const OPENUI_BUDGET_CARD = [
  "Here is your interactive budget comparison card:",
  "",
  "```openui",
  'header = CardHeader("Quarterly Cloud Budget", "Compare plans and insert a draft summary")',
  'chart = BarChart(["Q1", "Q2", "Q3", "Q4"], [Series("Basic", [120, 140, 150, 165]), Series("Pro", [240, 260, 290, 310])], "grouped", "Quarter", "USD", 160)',
  'planField = FormControl("Plan Tier", Select("plan", [SelectItem("basic", "Basic"), SelectItem("plus", "Plus"), SelectItem("pro", "Pro")], "Choose a tier", null, $plan))',
  'seatsField = FormControl("Team Seats", Slider("seats", "discrete", 1, 20, 1, [5], "Seats", null, $seats))',
  'applyBtn = Button("Insert Budget Draft", @ToAssistant("Apply selected budget plan"), "primary")',
  'resetBtn = Button("Copy Quick Note", @ToAssistant("Review quarterly budget numbers"), "secondary")',
  "actions = Buttons([applyBtn, resetBtn])",
  'form = Form("budget", actions, [planField, seatsField])',
  "root = Card([header, chart, form])",
  '$plan = "pro"',
  "$seats = [8]",
  "```",
].join("\n");

function savePngIfRequested(name: string, base64Png: string): string | undefined {
  if (!SCREENSHOT_DIR) return undefined;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const target = join(SCREENSHOT_DIR, name);
  writeFileSync(target, Buffer.from(base64Png, "base64"));
  return target;
}

function collectNodeText(node: unknown, out: string[]): void {
  if (typeof node === "string") {
    if (node.trim()) out.push(node.trim());
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectNodeText(item, out);
    return;
  }
  if (node && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    for (const key of ["label", "text", "value", "title", "description", "children", "nodes", "elements"]) {
      if (key in rec) collectNodeText(rec[key], out);
    }
  }
}

export default OpenCodeDriver.use(
  {
    opencode: { command: [CLI_BIN] },
    project: {
      name: "openui-gui-e2e",
      files: { "README.md": "# OpenUI GUI E2E\n" },
    },
    config: {
      plugins: [OPENUI_SERVER_PLUGIN],
    },
    hosts: {
      dark: guiWithPlugins(["opencode-openui"], {
        theme: "dark",
        viewport: { width: 1280, height: 960 },
        scale: 2,
        timeout: 30_000,
      }),
      light: guiWithPlugins(["opencode-openui"], {
        theme: "light",
        open: "manual",
        viewport: { width: 1280, height: 960 },
        scale: 2,
        timeout: 30_000,
      }),
      llm: llm({ requestTimeout: 30_000, settlementTimeout: 10_000 }),
    },
  },
  ({ act, hosts, opencode }) =>
    Effect.gen(function* () {
      const plugins = yield* opencode.plugin.list({});
      const openuiServer = plugins.data.find((p) => p.id === "opencode-openui");
      assert(
        openuiServer?.state.status === "active",
        `Expected opencode-openui server plugin to be active, got: ${JSON.stringify(openuiServer)}`,
      );

      yield* hosts.llm.serve(() => Stream.make(Llm.text(OPENUI_BUDGET_CARD)));

      // 1. Dark theme: submit prompt and wait for native OpenUI card to render.
      yield* hosts.dark.submit("Show quarterly cloud budget OpenUI card");
      yield* hosts.dark.waitFor("Quarterly Cloud Budget", { timeout: 20_000 });
      yield* hosts.dark.waitFor("Insert Budget Draft", { timeout: 20_000 });

      const darkSnap = yield* hosts.dark.snapshot();
      const darkTexts: string[] = [];
      collectNodeText(darkSnap, darkTexts);
      const darkJoined = darkTexts.join("\n");

      assert(darkJoined.includes("Quarterly Cloud Budget"), "Dark UI missing card header");
      assert(darkJoined.includes("Plan Tier"), "Dark UI missing Select form control");
      assert(darkJoined.includes("Team Seats"), "Dark UI missing Slider form control");
      assert(darkJoined.includes("Insert Budget Draft"), "Dark UI missing primary button");
      assert(darkJoined.includes("Copy Quick Note"), "Dark UI missing secondary button");
      assert(!darkJoined.includes("root = Card([header, chart, form])"), "Card fell back to raw openui code block");

      const darkFrame = yield* hosts.dark.captureImage();
      const darkSaved = savePngIfRequested("openui-dark-initial.png", darkFrame.data);

      // 2. Click the primary form button to open the confirmation dialog.
      const primaryBtn = yield* hosts.dark.getNode(
        { role: "button", label: "Insert Budget Draft" },
        { timeout: 10_000 },
      );
      yield* hosts.dark.click(primaryBtn);
      yield* hosts.dark.waitFor("Apply selected budget plan", { timeout: 10_000 });

      const darkConfirmFrame = yield* hosts.dark.captureImage();
      const darkConfirmSaved = savePngIfRequested("openui-dark-confirm.png", darkConfirmFrame.data);

      // 3. Confirm insertion in the dialog.
      const confirmSnap = yield* hosts.dark.snapshot();
      const confirmBtn = confirmSnap.nodes.find(
        (n) => n.role === "button" && (n.label === "插入草稿" || n.label === "Insert draft"),
      );
      assert(
        confirmBtn !== undefined,
        `Expected confirm dialog button ("插入草稿" / "Insert draft"), got buttons: ${JSON.stringify(
          confirmSnap.nodes.filter((n) => n.role === "button").map((n) => n.label),
        )}`,
      );
      yield* hosts.dark.click(confirmBtn);
      yield* hosts.dark.waitFor(
        () =>
          Effect.gen(function* () {
            const snap = yield* hosts.dark.snapshot();
            const stillOpen = snap.nodes.some(
              (n) => n.role === "button" && (n.label === "插入草稿" || n.label === "Insert draft"),
            );
            if (stillOpen) return false;
            return yield* hosts.dark.matches("Apply selected budget plan");
          }),
        { timeout: 10_000 },
      );

      const darkAfterInsertFrame = yield* hosts.dark.captureImage();
      const darkAfterInsertSaved = savePngIfRequested("openui-dark-after-insert.png", darkAfterInsertFrame.data);

      // 4. Light theme: start the second Rune host and wait for the same card.
      yield* act({ host: "env", op: "start", args: { host: "light" } });
      yield* hosts.light.submit("Show quarterly cloud budget OpenUI card in light mode");
      yield* hosts.light.waitFor("Quarterly Cloud Budget", { timeout: 20_000 });
      yield* hosts.light.waitFor("Insert Budget Draft", { timeout: 20_000 });

      const lightFrame = yield* hosts.light.captureImage();
      const lightSaved = savePngIfRequested("openui-light-initial.png", lightFrame.data);

      yield* Effect.log(
        `OPENUI GUI E2E PASSED: dark=${darkFrame.width}x${darkFrame.height} (${darkSaved ?? "mem"}), confirm=${darkConfirmSaved ?? "mem"}, afterInsert=${darkAfterInsertSaved ?? "mem"}, light=${lightFrame.width}x${lightFrame.height} (${lightSaved ?? "mem"})`,
      );
    }),
);
