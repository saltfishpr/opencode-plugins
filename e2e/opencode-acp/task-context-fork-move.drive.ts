import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, llm, OpenCodeDriver } from "opencode-drive";

import { assert, CLI_BIN, makeServerOnlyShim, REPO_ROOT } from "../helpers.js";

const ACP_PLUGIN = makeServerOnlyShim("opencode-acp", resolve(REPO_ROOT, "packages/opencode-acp/src/index.ts"));
const MOCK_ACP_AGENT = resolve(REPO_ROOT, "e2e/opencode-acp/mock-delayed-acp-agent.mjs");

export default OpenCodeDriver.use(
  {
    opencode: { command: [CLI_BIN] },
    project: {
      name: "acp-task-context-fork-move",
      files: { "README.md": "# ACP Task Context Fork Move\n" },
    },
    config: {
      plugins: [ACP_PLUGIN],
    },
    hosts: {
      llm: llm({ requestTimeout: 60_000, settlementTimeout: 10_000 }),
    },
  },
  ({ hosts, opencode, directory }) =>
    Effect.gen(function* () {
      let pluginStatus = yield* opencode.plugin.list({});
      let acpPlugin = pluginStatus.data.find((plugin) => plugin.id === "opencode-acp");
      while (acpPlugin?.state.status !== "active") {
        yield* Effect.sleep(100);
        pluginStatus = yield* opencode.plugin.list({});
        acpPlugin = pluginStatus.data.find((plugin) => plugin.id === "opencode-acp");
      }

      yield* opencode.rpc.call({
        rpcID: "acp",
        method: "saveAgent",
        location: { directory },
        input: {
          revision: 0,
          create: true,
          agent: {
            id: "e2e-delayed",
            name: "E2E Delayed Agent",
            command: process.execPath,
            args: [MOCK_ACP_AGENT],
            env: {},
          },
        },
      });

      const recorded: Array<{ tag: string; messages: Array<Record<string, unknown>> }> = [];
      let currentTag = "parent";
      let step = 0;

      yield* hosts.llm.serve((req: unknown) => {
        const body = ((req as Record<string, unknown>).body ?? req) as Record<string, unknown>;
        const messages = (body.messages ?? body.input ?? []) as Array<Record<string, unknown>>;
        recorded.push({ tag: currentTag, messages });

        step += 1;
        if (step === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_parent",
              name: "acp_delegate",
              input: { agent: "e2e-delayed", title: "Parent Task", prompt: "parent work" },
            }),
            Llm.finish("tool-calls"),
          );
        }
        return Stream.make(Llm.text(`REPLY_${step}`));
      });

      const parent = yield* opencode.session.create({
        title: "Parent With ACP Task",
        location: { directory: directory as never },
      });
      yield* opencode.session.prompt({ sessionID: parent.id, text: "DELEGATE_IN_PARENT" });
      while (step < 3) yield* Effect.sleep(100);
      yield* opencode.session.wait({ sessionID: parent.id });

      // Fork parent, then move the fork to another directory before its first prompt.
      const dirB = resolve(directory, "fork-target-dir");
      mkdirSync(dirB, { recursive: true });
      const forked = yield* opencode.session.fork({ sessionID: parent.id });
      yield* opencode.session.move({ sessionID: forked.id, directory: dirB as never });

      currentTag = "fork-first-step";
      yield* opencode.session.prompt({ sessionID: forked.id, text: "FIRST_PROMPT_IN_FORK" });
      yield* opencode.session.wait({ sessionID: forked.id });

      const forkReq = recorded.find((r) => r.tag === "fork-first-step")!;
      const acpMessages = forkReq.messages
        .filter((m) => typeof m.content === "string" && m.content.includes("ACP tasks in this session"))
        .map((m) => String(m.content));

      const hasParentTaskList = acpMessages.some((text) => text.includes("Parent Task"));
      const hasForkClearingNotice = acpMessages.some((text) => text.includes("ACP tasks in this session: none"));

      console.log(
        JSON.stringify(
          {
            hasParentTaskList,
            hasForkClearingNotice,
            acpMessagesInForkPrompt: acpMessages,
          },
          null,
          2,
        ),
      );

      assert(
        hasForkClearingNotice,
        "Expected forked session to emit the fork clearing notice to supersede inherited parent ACP task list",
      );
    }),
);
