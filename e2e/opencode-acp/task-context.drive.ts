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
      name: "acp-task-context-e2e",
      files: { "README.md": "# ACP Task Context E2E\n" },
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
      const pluginDeadline = Date.now() + 15_000;
      while (acpPlugin?.state.status !== "active" && Date.now() < pluginDeadline) {
        yield* Effect.sleep(100);
        pluginStatus = yield* opencode.plugin.list({});
        acpPlugin = pluginStatus.data.find((plugin) => plugin.id === "opencode-acp");
      }
      assert(
        acpPlugin?.state.status === "active",
        `Expected opencode-acp plugin to be active, got: ${JSON.stringify(acpPlugin ?? pluginStatus.data)}`,
      );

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

      let llmStep = 0;
      yield* hosts.llm.serve(() => {
        llmStep += 1;
        if (llmStep === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_acp_delegate",
              name: "acp_delegate",
              input: {
                agent: "e2e-delayed",
                title: "Delayed task",
                prompt: "do a delayed thing",
              },
            }),
            Llm.finish("tool-calls"),
          );
        }
        if (llmStep === 2) {
          return Stream.make(Llm.text("WAITING_FOR_DELAYED_TASK"));
        }
        return Stream.make(Llm.text("DELAYED_TASK_RECEIVED"));
      });

      const session = yield* opencode.session.create({
        title: "ACP Task Context E2E",
        location: { directory: directory as never },
      });
      yield* opencode.session.prompt({ sessionID: session.id, text: "RUN_ACP_TASK_CONTEXT" });

      const deadline = Date.now() + 60_000;
      let taskStatus;
      while (Date.now() < deadline) {
        const listResult = yield* opencode.rpc.call({
          rpcID: "acp",
          method: "listTasks",
          location: { directory },
          input: { sessionId: session.id },
        });
        const tasks = (listResult.output as { tasks?: Array<{ id: string; status: string }> } | undefined)?.tasks ?? [];
        taskStatus = tasks[0]?.status;
        if (taskStatus === "completed") break;
        yield* Effect.sleep(100);
      }
      assert(taskStatus === "completed", `Expected completed task, got ${String(taskStatus)}`);

      const syntheticDeadline = Date.now() + 15_000;
      while (llmStep < 3 && Date.now() < syntheticDeadline) {
        yield* Effect.sleep(100);
      }
      assert(llmStep >= 3, `Expected synthetic result turn, got llmStep=${llmStep}`);
      yield* opencode.session.wait({ sessionID: session.id });

      const rawMessages = yield* opencode.session.context({ sessionID: session.id });
      const messages = (rawMessages as ReadonlyArray<Record<string, unknown>>).map((message) => ({
        type: typeof message.type === "string" ? message.type : "",
        description: typeof message.description === "string" ? message.description : undefined,
        text: typeof message.text === "string" ? message.text : undefined,
      }));
      const instructionUpdates = messages.filter(
        (message) => message.description?.startsWith("Instructions updated") === true,
      );
      const taskSnapshots = messages.filter(
        (message) => message.type === "synthetic" && message.text?.includes("ACP tasks in this session") === true,
      );
      const entries = yield* opencode.session.instructions.entry.list({ sessionID: session.id });

      assert(
        instructionUpdates.length === 0,
        `Expected no native Instructions updated messages, got ${JSON.stringify(instructionUpdates)}`,
      );
      assert(
        !entries.some((entry) => entry.key === "acp-tasks"),
        `Expected no acp-tasks instruction entry, got ${JSON.stringify(entries)}`,
      );
      assert(
        taskSnapshots.length > 0,
        `Expected append-only ACP task context messages, got ${JSON.stringify(messages)}`,
      );

      yield* Effect.log(
        `ACP TASK CONTEXT E2E PASSED: snapshots=${taskSnapshots.length}, messages=${messages.map((message) => message.type).join(",")}`,
      );
    }),
);
