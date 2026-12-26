import { resolve } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, llm, OpenCodeDriver } from "opencode-drive";

import { assert, CLI_BIN, makeServerOnlyShim, REPO_ROOT } from "../helpers.js";

const ACP_PLUGIN = makeServerOnlyShim("opencode-acp", resolve(REPO_ROOT, "packages/opencode-acp/src/index.ts"));
const MOCK_ACP_AGENT = resolve(REPO_ROOT, "e2e/opencode-acp/mock-delayed-acp-agent.mjs");

const COMPACTION_SUMMARY = [
  "## Objective",
  "- Run an ACP task.",
  "",
  "## Requirements",
  "- (none)",
  "",
  "## Decisions",
  "- (none)",
  "",
  "## Work State",
  "### Completed",
  "- Ran ACP task.",
  "### Active",
  "- (none)",
  "### Blocked",
  "- (none)",
  "",
  "## Next Move",
  "1. Continue.",
  "",
  "## Relevant Files",
  "- (none)",
  "",
  "## Important Context",
  "- (none)",
].join("\n");

export default OpenCodeDriver.use(
  {
    opencode: { command: [CLI_BIN] },
    project: {
      name: "acp-task-context-compaction",
      files: { "README.md": "# ACP Task Context Compaction\n" },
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
      let currentTag = "setup";
      let step = 0;

      yield* hosts.llm.serve((req: unknown) => {
        const body = ((req as Record<string, unknown>).body ?? req) as Record<string, unknown>;
        const messages = (body.messages ?? body.input ?? []) as Array<Record<string, unknown>>;
        recorded.push({ tag: currentTag, messages });

        const last = String(messages[messages.length - 1]?.content ?? "");
        if (last.includes("summarize the conversation") || last.includes("Update the existing checkpoint")) {
          return Stream.make(Llm.text(COMPACTION_SUMMARY));
        }

        step += 1;
        if (step === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_delegate",
              name: "acp_delegate",
              input: { agent: "e2e-delayed", title: "Task 1", prompt: "do work" },
            }),
            Llm.finish("tool-calls"),
          );
        }
        return Stream.make(Llm.text(`REPLY_${step}`));
      });

      const session = yield* opencode.session.create({
        title: "Compaction Task Context",
        location: { directory: directory as never },
      });
      yield* opencode.session.prompt({ sessionID: session.id, text: "DELEGATE_TASK" });
      while (step < 3) yield* Effect.sleep(100);
      yield* opencode.session.wait({ sessionID: session.id });

      // Queue a prompt immediately after compaction so the post-compaction step starts right after compaction ends.
      currentTag = "post-compact";
      yield* opencode.session.compact({ sessionID: session.id });
      yield* opencode.session.prompt({
        sessionID: session.id,
        text: "PROMPT_IMMEDIATELY_AFTER_COMPACT",
        delivery: "queue",
      });
      yield* opencode.session.wait({ sessionID: session.id });

      const postCompactReqs = recorded.filter((r) => r.tag === "post-compact");
      const postCompactStepReq = postCompactReqs[postCompactReqs.length - 1]!;
      const postCompactHasSnapshot = postCompactStepReq.messages.some(
        (m) => typeof m.content === "string" && m.content.includes("ACP tasks in this session"),
      );

      // Send a second prompt after waiting 200ms to observe the late-arriving snapshot.
      yield* Effect.sleep(200);
      currentTag = "next-turn";
      yield* opencode.session.prompt({ sessionID: session.id, text: "NEXT_TURN_AFTER_WAIT" });
      yield* opencode.session.wait({ sessionID: session.id });
      const nextTurnReq = recorded.find((r) => r.tag === "next-turn")!;
      const nextTurnHasSnapshot = nextTurnReq.messages.some(
        (m) => typeof m.content === "string" && m.content.includes("ACP tasks in this session"),
      );

      console.log(
        JSON.stringify({
          postCompactStepMessageRoles: postCompactStepReq.messages.map((m) => m.role),
          postCompactHasSnapshot,
          nextTurnHasSnapshot,
        }),
      );

      assert(
        postCompactHasSnapshot,
        "Expected post-compaction step to include re-emitted ACP task context snapshot, but it was missing (arrived late on next turn instead)",
      );
    }),
);
