import { join, resolve } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, llm, OpenCodeDriver } from "opencode-drive";

import { assert, CLI_BIN, makeServerOnlyShim, REPO_ROOT } from "../helpers.js";

const ACP_PLUGIN = makeServerOnlyShim("opencode-acp", resolve(REPO_ROOT, "packages/opencode-acp/src/index.ts"));
const MOCK_ACP_AGENT = resolve(REPO_ROOT, "e2e/opencode-acp/mock-image-acp-agent.mjs");
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

interface TimelineImageContent {
  readonly type: "content";
  readonly content: {
    readonly type: "image";
    readonly data: string;
    readonly mimeType: string;
    readonly uri?: string | null;
  };
}

interface TimelineToolCall {
  readonly seq: number;
  readonly type: "tool_call";
  readonly toolCallId: string;
  readonly title: string | null;
  readonly name: string | null;
  readonly kind: string | null;
  readonly status: string | null;
  readonly locations: ReadonlyArray<{ readonly path: string }>;
  readonly content: ReadonlyArray<
    | { readonly type: "content"; readonly content: { readonly type: "text"; readonly text: string } }
    | TimelineImageContent
    | { readonly type: string }
  >;
}

function hasImageContent(item: TimelineToolCall): item is TimelineToolCall & {
  readonly content: ReadonlyArray<TimelineImageContent>;
} {
  return item.content.some(
    (entry) => entry.type === "content" && (entry as TimelineImageContent).content.type === "image",
  );
}

function imageEntries(item: TimelineToolCall): TimelineImageContent[] {
  return item.content.filter(
    (entry): entry is TimelineImageContent =>
      entry.type === "content" && (entry as TimelineImageContent).content.type === "image",
  );
}

export default OpenCodeDriver.use(
  {
    opencode: { command: [CLI_BIN] },
    project: {
      name: "acp-timeline-images-e2e",
      files: { "README.md": "# ACP Timeline Images E2E\n" },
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
            id: "e2e-custom-agy",
            name: "E2E Mock Agy",
            command: process.execPath,
            args: [MOCK_ACP_AGENT],
            env: {},
          },
        },
      });

      const imagePath = join(directory, "timeline-image.png");
      let llmStep = 0;
      yield* hosts.llm.serve(() => {
        llmStep += 1;
        if (llmStep === 1) {
          return Stream.make(
            Llm.toolCall({
              index: 0,
              id: "call_acp_delegate_image",
              name: "acp_delegate",
              input: {
                agent: "e2e-custom-agy",
                title: "ACP Timeline Image E2E",
                prompt: `ACP_IMAGE_PAYLOAD:${JSON.stringify({ imagePath })}`,
              },
            }),
            Llm.finish("tool-calls"),
          );
        }
        if (llmStep === 2) {
          return Stream.make(Llm.text("WAITING_FOR_ACP_IMAGE_TASK"));
        }
        return Stream.make(Llm.text("ACP_IMAGE_E2E_COMPLETE"));
      });

      const session = yield* opencode.session.create({
        title: "ACP Timeline Images E2E",
        location: { directory: directory as never },
      });
      yield* opencode.session.prompt({ sessionID: session.id, text: "RUN_ACP_IMAGE_E2E" });

      const deadline = Date.now() + 60_000;
      let taskId: string | undefined;
      let taskStatus: string | undefined;
      let timelineToolCalls: TimelineToolCall[] = [];

      while (Date.now() < deadline) {
        const listResult = yield* opencode.rpc.call({
          rpcID: "acp",
          method: "listTasks",
          location: { directory },
          input: { sessionId: session.id },
        });
        const tasks = (listResult.output as { tasks?: Array<{ id: string; status: string }> } | undefined)?.tasks ?? [];
        const task = tasks[0];
        if (task !== undefined) {
          taskId = task.id;
          taskStatus = task.status;
          const timelineResult = yield* opencode.rpc.call({
            rpcID: "acp",
            method: "getTaskTimeline",
            location: { directory },
            input: { sessionId: session.id, taskId: task.id },
          });
          const timeline = (timelineResult.output as { timeline?: { items?: Array<{ type: string }> } } | undefined)
            ?.timeline;
          const items = (timeline?.items ?? []).filter(
            (item) => item.type === "tool_call",
          ) as unknown as TimelineToolCall[];
          const imageItems = items.filter(hasImageContent);
          if (task.status === "completed" && imageItems.length >= 2) {
            timelineToolCalls = items;
            break;
          }
        }
        yield* Effect.sleep(100);
      }

      assert(taskId !== undefined, "Expected an ACP task to be created");
      assert(taskStatus === "completed", `Expected ACP task completed, got ${String(taskStatus)}`);
      assert(timelineToolCalls.length >= 2, `Expected 2 tool calls, got ${timelineToolCalls.length}`);

      const readTool = timelineToolCalls.find((item) => item.toolCallId === "image-read-1");
      const offloadTool = timelineToolCalls.find((item) => item.toolCallId === "image-offload-1");
      assert(readTool !== undefined, "Missing agy read_file tool call");
      assert(offloadTool !== undefined, "Missing offloaded resource tool call");

      assert(readTool.title === null, `Expected read tool title normalized to null, got ${String(readTool.title)}`);
      assert(
        readTool.locations.some((location) => location.path === imagePath),
        `Expected read tool locations to contain ${imagePath}, got ${JSON.stringify(readTool.locations)}`,
      );
      const readImages = imageEntries(readTool);
      assert(readImages.length === 1, `Expected one image on read tool, got ${readImages.length}`);
      assert(
        readImages[0]!.content.mimeType === "image/png",
        `Unexpected mimeType: ${readImages[0]!.content.mimeType}`,
      );
      assert(readImages[0]!.content.data === PNG_BASE64, "Read tool image base64 mismatch");
      assert(readImages[0]!.content.uri === imagePath, `Unexpected image uri: ${String(readImages[0]!.content.uri)}`);

      const offloadImages = imageEntries(offloadTool);
      assert(offloadImages.length === 1, `Expected one image on offloaded tool, got ${offloadImages.length}`);
      assert(offloadImages[0]!.content.data === PNG_BASE64, "Offloaded tool image base64 mismatch");
      const firstOffloadEntry = offloadTool.content[0];
      assert(
        firstOffloadEntry?.type === "content" && (firstOffloadEntry as TimelineImageContent).content.type === "image",
        "Offloaded image should be placed before original text details",
      );
      const placeholderText = readTool.content.find(
        (entry) => entry.type === "content" && (entry as { content?: { type?: string } }).content?.type === "text",
      );
      assert(placeholderText === undefined, "Read tool placeholder text should be replaced by the image block");

      const syntheticDeadline = Date.now() + 15_000;
      while (llmStep < 3 && Date.now() < syntheticDeadline) {
        yield* Effect.sleep(100);
      }
      assert(llmStep >= 3, `Expected synthetic ACP result turn, got llmStep=${llmStep}`);
      yield* opencode.session.wait({ sessionID: session.id });

      yield* Effect.log(
        `ACP TIMELINE IMAGE E2E PASSED: task=${taskId}, readSeq=${readTool.seq}, offloadSeq=${offloadTool.seq}, imageBytes=${Buffer.from(PNG_BASE64, "base64").length}`,
      );
    }),
);
