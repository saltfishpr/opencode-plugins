import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, llm, OpenCodeDriver } from "opencode-drive";

import { assert, CLI_BIN, makeServerOnlyShim, REPO_ROOT } from "../helpers.js";

const MAILBOX_PLUGIN = makeServerOnlyShim(
  "opencode-mailbox",
  resolve(REPO_ROOT, "packages/opencode-mailbox/src/index.ts"),
);
const PSTACK_PLUGIN = makeServerOnlyShim(
  "opencode-pstack",
  resolve(REPO_ROOT, "packages/opencode-pstack/src/index.ts"),
);
const ACP_PLUGIN = makeServerOnlyShim("opencode-acp", resolve(REPO_ROOT, "packages/opencode-acp/src/index.ts"));
const MOCK_ACP_AGENT = resolve(REPO_ROOT, "e2e/opencode-mailbox/mock-mailbox-acp-agent.mjs");
const MAILBOX_DATA_DIR = mkdtempSync(join(tmpdir(), "opencode-mailbox-e2e-"));
const ACP_REPORT_FILE = join(MAILBOX_DATA_DIR, "acp-report.json");

function userText(message: { role?: string; content?: unknown } | undefined): string {
  if (message?.role !== "user") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type?: string; text?: string } => Boolean(part) && typeof part === "object")
      .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function firstUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const raw of messages) {
    const text = userText(raw as { role?: string; content?: unknown });
    if (text.length > 0) return text;
  }
  return "";
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = userText(messages[i] as { role?: string; content?: unknown });
    if (text.length > 0) return text;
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

function parseReportFromText(text: string): Record<string, unknown> | undefined {
  const marker = "ACP_MAILBOX_REPORT:";
  const index = text.indexOf(marker);
  if (index < 0) return undefined;
  return parseLeadingJsonObject(text.slice(index + marker.length));
}

export default OpenCodeDriver.use(
  {
    opencode: {
      command: [CLI_BIN],
      env: {
        OPENCODE_MAILBOX_DATA_DIR: MAILBOX_DATA_DIR,
      },
    },
    project: {
      name: "mailbox-e2e",
      files: { "README.md": "# Mailbox E2E\n" },
    },
    config: {
      plugins: [MAILBOX_PLUGIN, PSTACK_PLUGIN, ACP_PLUGIN],
    },
    hosts: {
      llm: llm({ requestTimeout: 60_000, settlementTimeout: 10_000 }),
    },
  },
  ({ hosts, opencode, directory }) =>
    Effect.gen(function* () {
      try {
        const pluginDeadline = Date.now() + 20_000;
        let pluginStatus = yield* opencode.plugin.list({});
        while (Date.now() < pluginDeadline) {
          const ready = ["opencode-mailbox", "opencode-pstack", "opencode-acp"].every(
            (id) => pluginStatus.data.find((plugin) => plugin.id === id)?.state.status === "active",
          );
          if (ready) break;
          yield* Effect.sleep(100);
          pluginStatus = yield* opencode.plugin.list({});
        }
        for (const expectedId of ["opencode-mailbox", "opencode-pstack", "opencode-acp"]) {
          const found = pluginStatus.data.find((plugin) => plugin.id === expectedId);
          assert(
            found?.state.status === "active",
            `Expected plugin "${expectedId}" active, got: ${JSON.stringify(found ?? pluginStatus.data)}`,
          );
        }

        yield* opencode.rpc.call({
          rpcID: "acp",
          method: "saveAgent",
          location: { directory },
          input: {
            revision: 0,
            create: true,
            agent: {
              id: "e2e-mailbox",
              name: "E2E Mailbox ACP",
              command: process.execPath,
              args: [MOCK_ACP_AGENT],
              env: { E2E_MAILBOX_REPORT_FILE: ACP_REPORT_FILE },
            },
          },
        });

        let childStep = 0;
        let rootStartStep = 0;
        let readStep = 0;
        let inboxIDs: string[] = [];
        const readBodies: string[] = [];

        yield* hosts.llm.serve((request) => {
          const body = (request.body ?? {}) as Record<string, unknown>;
          const firstUser = firstUserText(body);
          const latestUser = lastUserText(body);

          if (firstUser.includes("NATIVE_CHILD_TASK")) {
            childStep += 1;
            if (childStep === 1) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_child_directory",
                  name: "mailbox",
                  input: { action: "directory" },
                }),
                Llm.finish("tool-calls"),
              );
            }
            if (childStep === 2) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_child_send",
                  name: "mailbox",
                  input: {
                    action: "send",
                    to: "parent",
                    key: "native-e2e-1",
                    body: "hello from native child",
                    kind: "finding",
                  },
                }),
                Llm.finish("tool-calls"),
              );
            }
            return Stream.make(Llm.text("NATIVE_CHILD_DONE"));
          }

          if (latestUser.includes("E2E_MAILBOX_READ")) {
            readStep += 1;
            if (readStep === 1) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_root_inbox",
                  name: "mailbox",
                  input: { action: "inbox" },
                }),
                Llm.finish("tool-calls"),
              );
            }
            if (readStep === 2) {
              const parsed = parseLeadingJsonObject(lastToolContent(body));
              const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
              inboxIDs = messages
                .map((message) =>
                  message && typeof message === "object" ? (message as { id?: unknown }).id : undefined,
                )
                .filter((id): id is string => typeof id === "string");
              assert(inboxIDs.length >= 2, `Expected at least 2 inbox messages, got: ${lastToolContent(body)}`);
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_root_read_1",
                  name: "mailbox",
                  input: { action: "read", id: inboxIDs[0] },
                }),
                Llm.finish("tool-calls"),
              );
            }
            if (readStep === 3) {
              const parsed = parseLeadingJsonObject(lastToolContent(body));
              const bodyText = (parsed?.message as { body?: unknown } | undefined)?.body;
              if (typeof bodyText === "string") readBodies.push(bodyText);
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_root_read_2",
                  name: "mailbox",
                  input: { action: "read", id: inboxIDs[1] },
                }),
                Llm.finish("tool-calls"),
              );
            }
            const parsed = parseLeadingJsonObject(lastToolContent(body));
            const bodyText = (parsed?.message as { body?: unknown } | undefined)?.body;
            if (typeof bodyText === "string") readBodies.push(bodyText);
            return Stream.make(Llm.text("MAILBOX_READ_DONE"));
          }

          if (firstUser.includes("E2E_MAILBOX_START")) {
            rootStartStep += 1;
            if (rootStartStep === 1) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_root_delegate_native",
                  name: "pstack_delegate",
                  input: {
                    agent: "general",
                    model: "inherit-parent",
                    background: false,
                    title: "Mailbox Native",
                    prompt: "NATIVE_CHILD_TASK",
                    mailbox: true,
                  },
                }),
                Llm.finish("tool-calls"),
              );
            }
            if (rootStartStep === 2) {
              return Stream.make(
                Llm.toolCall({
                  index: 0,
                  id: "call_root_delegate_acp",
                  name: "acp_delegate",
                  input: {
                    agent: "e2e-mailbox",
                    title: "Mailbox ACP",
                    prompt: "ACP_MAILBOX_TASK",
                    mailbox: true,
                  },
                }),
                Llm.finish("tool-calls"),
              );
            }
            if (rootStartStep === 3) return Stream.make(Llm.text("ROOT_WAITING_FOR_ACP"));
            return Stream.make(Llm.text("ROOT_ACP_NOTIFIED"));
          }

          return Stream.make(Llm.text("UNEXPECTED_LLM_REQUEST"));
        });

        const session = yield* opencode.session.create({
          title: "Mailbox E2E",
          location: { directory: directory as never },
        });
        yield* opencode.session.prompt({ sessionID: session.id, text: "E2E_MAILBOX_START" });

        const taskDeadline = Date.now() + 60_000;
        let taskStatus: string | undefined;
        while (Date.now() < taskDeadline) {
          const listResult = yield* opencode.rpc.call({
            rpcID: "acp",
            method: "listTasks",
            location: { directory },
            input: { sessionId: session.id },
          });
          const tasks =
            (listResult.output as { tasks?: Array<{ id: string; status: string }> } | undefined)?.tasks ?? [];
          taskStatus = tasks[0]?.status;
          if (taskStatus === "completed") break;
          yield* Effect.sleep(100);
        }
        assert(taskStatus === "completed", `Expected ACP task completed, got ${String(taskStatus)}`);

        const notifyDeadline = Date.now() + 15_000;
        while (rootStartStep < 4 && Date.now() < notifyDeadline) yield* Effect.sleep(100);
        assert(rootStartStep >= 4, `Expected ACP result notification step, got rootStartStep=${rootStartStep}`);
        yield* opencode.session.wait({ sessionID: session.id });

        yield* opencode.session.prompt({ sessionID: session.id, text: "E2E_MAILBOX_READ" });
        const readDeadline = Date.now() + 30_000;
        while (readStep < 4 && Date.now() < readDeadline) yield* Effect.sleep(100);
        assert(readStep >= 4, `Expected mailbox read flow steps, got readStep=${readStep}`);
        yield* opencode.session.wait({ sessionID: session.id });

        assert(
          readBodies.includes("hello from native child"),
          `Expected native child mail, got: ${JSON.stringify(readBodies)}`,
        );
        assert(
          readBodies.includes("hello from acp child"),
          `Expected ACP child mail, got: ${JSON.stringify(readBodies)}`,
        );

        const rawMessages = yield* opencode.session.context({ sessionID: session.id });
        const allText = JSON.stringify(rawMessages);
        const report = parseReportFromText(allText) ?? JSON.parse(readFileSync(ACP_REPORT_FILE, "utf8"));
        assert(
          report.promptHasConstantBlock === true,
          `Expected ACP prompt constantBlock, got: ${JSON.stringify(report)}`,
        );
        const pending = report.pending as { tools?: string[]; pendingBlocked?: boolean; error?: string } | undefined;
        assert(
          Array.isArray(pending?.tools) && pending.tools.includes("mailbox"),
          `Expected pending MCP tools to include mailbox, got: ${JSON.stringify(pending)}`,
        );
        assert(
          pending?.pendingBlocked === true,
          `Expected pending tools/call blocked, got: ${JSON.stringify(pending)}`,
        );
        const active = report.active as
          { directory?: { address?: string }; send?: { status?: string; error?: unknown } } | undefined;
        assert(
          typeof active?.directory?.address === "string" && active.directory.address.startsWith("mbx:"),
          `Expected active ACP mailbox directory, got: ${JSON.stringify(active)}`,
        );
        assert(
          active?.send?.status === "queued",
          `Expected active ACP mailbox send queued, got: ${JSON.stringify(active)}`,
        );

        const sessions = yield* opencode.session.list({ directory: directory as never });
        const child = sessions.data.find((item) => item.parentID === session.id);
        assert(child !== undefined, `Expected native child session under ${session.id}`);
        const entries = yield* opencode.session.instructions.entry.list({ sessionID: child.id });
        const mailboxEntry = entries.find((entry) => entry.key === "opencode-mailbox");
        assert(
          mailboxEntry !== undefined && typeof mailboxEntry.value === "string" && mailboxEntry.value.includes("mbx:"),
          `Expected mailbox session instruction on child, got: ${JSON.stringify(entries)}`,
        );

        yield* Effect.log(
          `MAILBOX E2E PASSED: native=${readBodies.join(" | ")}, acpTools=${pending.tools.join(",")}, pendingBlocked=${pending.pendingBlocked}, childEntry=${mailboxEntry.key}`,
        );
      } finally {
        rmSync(MAILBOX_DATA_DIR, { recursive: true, force: true });
      }
    }),
);
