import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, llm, OpenCodeDriver } from "opencode-drive";

import { assert, CLI_BIN, makeServerOnlyShim, REPO_ROOT } from "../helpers.js";

const ACP_PLUGIN = makeServerOnlyShim("opencode-acp", resolve(REPO_ROOT, "packages/opencode-acp/src/index.ts"));
const MOCK_ACP_AGENT = resolve(REPO_ROOT, "e2e/opencode-acp/mock-delayed-acp-agent.mjs");

const COMPACTION_SUMMARY = [
  "## Objective",
  "- Run ACP tasks across locations.",
  "",
  "## Requirements",
  "- (none)",
  "",
  "## Decisions",
  "- (none)",
  "",
  "## Work State",
  "### Completed",
  "- Ran tasks.",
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
      name: "acp-task-context-move",
      files: { "README.md": "# ACP Task Context Move\n" },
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
      let currentTag = "init";
      let handler: (req: unknown) => Stream.Stream<unknown> = () => Stream.make(Llm.text("OK"));

      yield* hosts.llm.serve((req: unknown) => {
        const body = ((req as Record<string, unknown>).body ?? req) as Record<string, unknown>;
        const messages = (body.messages ?? body.input ?? []) as Array<Record<string, unknown>>;
        recorded.push({ tag: currentTag, messages });
        return handler(req) as never;
      });

      const dirB = resolve(directory, "subdir-b");
      mkdirSync(dirB, { recursive: true });

      // --- Case A: Move A -> B (delegate running task) -> A (task cancelled on move) -> prompt in A ---
      const sA = yield* opencode.session.create({
        title: "Move Cancelled Task Context",
        location: { directory: directory as never },
      });
      currentTag = "caseA-initA";
      handler = () => Stream.make(Llm.text("IN_A_1"));
      yield* opencode.session.prompt({ sessionID: sA.id, text: "INIT_IN_A" });
      yield* opencode.session.wait({ sessionID: sA.id });

      yield* opencode.session.move({ sessionID: sA.id, directory: dirB as never });
      let stepB = 0;
      currentTag = "caseA-inB";
      handler = () => {
        stepB += 1;
        if (stepB === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_move_b",
              name: "acp_delegate",
              input: { agent: "e2e-delayed", title: "Task In B", prompt: "slow work" },
            }),
            Llm.finish("tool-calls"),
          );
        }
        return Stream.make(Llm.text("LAUNCHED_IN_B"));
      };
      yield* opencode.session.prompt({ sessionID: sA.id, text: "DELEGATE_IN_B" });
      yield* opencode.session.wait({ sessionID: sA.id });

      // Move back to A while Task In B is still running; B cancels it in storage with no synthetic result.
      yield* opencode.session.move({ sessionID: sA.id, directory: directory as never });
      yield* Effect.sleep(400);

      const storedAfterReturn = (
        (yield* opencode.rpc.call({
          rpcID: "acp",
          method: "listTasks",
          location: { directory },
          input: { sessionId: sA.id },
        })).output as { tasks: Array<{ id: string; title: string; status: string }> }
      ).tasks;

      currentTag = "caseA-backInA";
      handler = () => Stream.make(Llm.text("BACK_IN_A"));
      yield* opencode.session.prompt({ sessionID: sA.id, text: "PROMPT_BACK_IN_A" });
      yield* opencode.session.wait({ sessionID: sA.id });

      const caseABackReq = recorded.find((r) => r.tag === "caseA-backInA")!;
      const caseASnapshots = caseABackReq.messages
        .filter((m) => typeof m.content === "string" && m.content.startsWith("ACP tasks in this session"))
        .map((m) => String(m.content));

      // --- Case B: A (T1 completes) -> B (T2 completes) -> A -> compact -> prompt in A ---
      const sB = yield* opencode.session.create({
        title: "Move Compact Task Context",
        location: { directory: directory as never },
      });
      let sBStepA = 0;
      currentTag = "caseB-inA";
      handler = () => {
        sBStepA += 1;
        if (sBStepA === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_b_t1",
              name: "acp_delegate",
              input: { agent: "e2e-delayed", title: "Task From A", prompt: "work A" },
            }),
            Llm.finish("tool-calls"),
          );
        }
        return Stream.make(Llm.text(`B_A_${sBStepA}`));
      };
      yield* opencode.session.prompt({ sessionID: sB.id, text: "DELEGATE_T1" });
      while (sBStepA < 3) yield* Effect.sleep(100);
      yield* opencode.session.wait({ sessionID: sB.id });

      yield* opencode.session.move({ sessionID: sB.id, directory: dirB as never });
      let sBStepB = 0;
      currentTag = "caseB-inB";
      handler = () => {
        sBStepB += 1;
        if (sBStepB === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_b_t2",
              name: "acp_delegate",
              input: { agent: "e2e-delayed", title: "Task From B", prompt: "work B" },
            }),
            Llm.finish("tool-calls"),
          );
        }
        return Stream.make(Llm.text(`B_B_${sBStepB}`));
      };
      yield* opencode.session.prompt({ sessionID: sB.id, text: "DELEGATE_T2" });
      while (sBStepB < 3) yield* Effect.sleep(100);
      yield* opencode.session.wait({ sessionID: sB.id });

      yield* opencode.session.move({ sessionID: sB.id, directory: directory as never });
      currentTag = "caseB-compact";
      handler = () => Stream.make(Llm.text(COMPACTION_SUMMARY));
      yield* opencode.session.compact({ sessionID: sB.id });
      yield* opencode.session.wait({ sessionID: sB.id });
      yield* Effect.sleep(300);

      currentTag = "caseB-afterCompact";
      handler = () => Stream.make(Llm.text("AFTER_COMPACT"));
      yield* opencode.session.prompt({ sessionID: sB.id, text: "PROMPT_AFTER_COMPACT" });
      yield* opencode.session.wait({ sessionID: sB.id });

      const caseBReq = recorded.find((r) => r.tag === "caseB-afterCompact")!;
      const caseBReemitted = caseBReq.messages
        .filter((m) => typeof m.content === "string" && m.content.startsWith("ACP tasks in this session"))
        .map((m) => String(m.content));

      console.log(
        JSON.stringify(
          {
            caseA: {
              storedTasksInA: storedAfterReturn.map((t) => ({ id: t.id, title: t.title, status: t.status })),
              emittedSnapshots: caseASnapshots,
            },
            caseB: {
              reemittedSnapshotAfterCompactInA: caseBReemitted,
            },
          },
          null,
          2,
        ),
      );

      assert(
        caseASnapshots.some((s) => s.includes("cancelled") && s.includes("Task In B")),
        "Case A failed: returning to Location A never emitted a snapshot showing Task In B was cancelled",
      );
      assert(
        caseBReemitted.some((s) => s.includes("Task From A") && s.includes("Task From B")),
        "Case B failed: post-compaction re-emit in Location A omitted Task From B",
      );
    }),
);
