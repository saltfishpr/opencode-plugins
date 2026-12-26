import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ToolCallContent } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TimelineToolCallItem } from "../src/acp/index.js";
import type { AgentConfig } from "../src/config.js";
import {
  agyAdapter,
  createDefaultAdapterRegistry,
  type ResolvedTimelineProjector,
} from "../src/runtime/adapters/index.js";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const AGY_CONFIG: AgentConfig = {
  id: "agy",
  name: "Antigravity",
  command: "agy",
  args: [],
  env: {},
  enabled: true,
  defaultMode: "",
};

function makeToolCall(overrides: Partial<TimelineToolCallItem> = {}): TimelineToolCallItem {
  return {
    type: "tool_call",
    seq: 1,
    turn: 1,
    toolCallId: "call-1",
    title: "read_file",
    name: "read_file",
    kind: "read",
    status: "completed",
    content: [],
    locations: [],
    diffs: [],
    terminals: [],
    sessions: [],
    ...overrides,
  };
}

function imageContent(item: TimelineToolCallItem): Extract<ToolCallContent, { type: "content" }> {
  const entry = item.content[0];
  if (entry?.type !== "content") {
    throw new Error("expected tool call content entry");
  }
  return entry;
}

describe("agy timeline adapter", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "opencode-acp-agy-adapter-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function createProjector(): ResolvedTimelineProjector {
    return createDefaultAdapterRegistry().createSessionProjector({
      taskId: "task-1",
      cwd: dir,
      agentId: "agy",
      agentConfig: AGY_CONFIG,
      agentInfo: { name: "Antigravity ACP Server", version: "1.0.0" },
      agentCapabilities: null,
    });
  }

  it("replaces the read_file placeholder with the resolved image block", () => {
    const imagePath = path.join(dir, "diagram.png");
    writeFileSync(imagePath, PNG_BYTES);
    const item = makeToolCall({
      rawInput: { Path: "diagram.png" },
      content: [{ type: "content", content: { type: "text", text: "Showing binary file of type image/png" } }],
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated.type).toBe("tool_call");
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.title).toBeNull();
    expect(decorated.locations).toEqual([{ path: imagePath }]);
    expect(decorated.content).toHaveLength(1);
    const entry = imageContent(decorated);
    expect(entry.content.type).toBe("image");
    if (entry.content.type !== "image") throw new Error("expected image content");
    expect(entry.content.mimeType).toBe("image/png");
    expect(entry.content.data).toBe(PNG_BYTES.toString("base64"));
    expect(entry.content.uri).toBe(imagePath);
  });

  it("sniffs the image MIME type from file bytes and falls back to the tool location", () => {
    const imagePath = path.join(dir, "renamed.bin");
    writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    const item = makeToolCall({
      kind: "read",
      name: "read",
      title: "Read",
      rawInput: {},
      locations: [{ path: imagePath }],
      content: [{ type: "content", content: { type: "text", text: "Showing binary file of type image/png" } }],
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated.type).toBe("tool_call");
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.title).toBeNull();
    const entry = imageContent(decorated);
    expect(entry.content.type).toBe("image");
    if (entry.content.type !== "image") throw new Error("expected image content");
    expect(entry.content.mimeType).toBe("image/jpeg");
    expect(entry.content.uri).toBe(imagePath);
  });

  it("adds offloaded resource images before the original text details", () => {
    const imagePath = path.join(dir, "capture 1.png");
    writeFileSync(imagePath, PNG_BYTES);
    const resourceLine = `[Resource offloaded to ${pathToFileURL(imagePath).href}]`;
    const originalText = `Captured output\n${resourceLine}\nDone`;
    const item = makeToolCall({
      title: "run_command",
      name: "run_command",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: originalText } }],
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated.type).toBe("tool_call");
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.content).toHaveLength(2);
    const image = imageContent(decorated);
    expect(image.content.type).toBe("image");
    if (image.content.type !== "image") throw new Error("expected image content");
    expect(image.content.mimeType).toBe("image/png");
    expect(image.content.data).toBe(PNG_BYTES.toString("base64"));
    expect(image.content.uri).toBe(imagePath);
    const text = decorated.content[1];
    expect(text).toEqual({ type: "content", content: { type: "text", text: originalText } });
  });

  it("scans string rawOutput for offloaded resource lines", () => {
    const imagePath = path.join(dir, "raw.png");
    writeFileSync(imagePath, PNG_BYTES);
    const item = makeToolCall({
      title: "run_command",
      name: "run_command",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: "tool details" } }],
      rawOutput: `[Resource offloaded to ${pathToFileURL(imagePath).href}]`,
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated.type).toBe("tool_call");
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.content).toHaveLength(2);
    const image = imageContent(decorated);
    expect(image.content.type).toBe("image");
    if (image.content.type !== "image") throw new Error("expected image content");
    expect(image.content.uri).toBe(imagePath);
  });

  it("leaves tool calls that already carry a protocol image block unchanged", () => {
    const item = makeToolCall({
      title: "run_command",
      name: "run_command",
      kind: "execute",
      content: [
        {
          type: "content",
          content: { type: "image", data: "existing", mimeType: "image/png", uri: "file:///existing.png" },
        },
        { type: "content", content: { type: "text", text: "Showing binary file of type image/png" } },
      ],
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated).toBe(item);
    expect(decorated.type).toBe("tool_call");
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.content).toBe(item.content);
  });

  it("preserves the original item when a read image is missing, non-image or oversized", () => {
    const placeholder: ToolCallContent[] = [
      { type: "content", content: { type: "text", text: "Showing binary file of type image/png" } },
    ];
    const readItem = (imagePath: string) =>
      makeToolCall({
        title: null,
        rawInput: { Path: imagePath },
        locations: [{ path: imagePath }],
        content: placeholder,
      });

    const projector = createProjector();

    const missingItem = readItem(path.join(dir, "missing.png"));
    expect(projector.projectItem(missingItem)).toBe(missingItem);

    const nonImagePath = path.join(dir, "fake.png");
    writeFileSync(nonImagePath, "not an image");
    const nonImageItem = readItem(nonImagePath);
    expect(projector.projectItem(nonImageItem)).toBe(nonImageItem);

    const oversizedPath = path.join(dir, "huge.png");
    const oversizedBytes = Buffer.alloc(4 * 1024 * 1024 + 1);
    PNG_BYTES.copy(oversizedBytes, 0, 0, 8);
    writeFileSync(oversizedPath, oversizedBytes);
    const oversizedItem = readItem(oversizedPath);
    expect(projector.projectItem(oversizedItem)).toBe(oversizedItem);
  });

  it("adds a resolved path only once when it is referenced multiple times", () => {
    const imagePath = path.join(dir, "duplicate.png");
    writeFileSync(imagePath, PNG_BYTES);
    const url = pathToFileURL(imagePath).href;
    const originalText = `[Resource offloaded to ${url}]\n[Resource offloaded to ${url}]`;
    const item = makeToolCall({
      title: "run_command",
      name: "run_command",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: originalText } }],
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated.type).toBe("tool_call");
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.content).toHaveLength(2);
    const image = imageContent(decorated);
    expect(image.content.type).toBe("image");
    if (image.content.type !== "image") throw new Error("expected image content");
    expect(image.content.uri).toBe(imagePath);
    expect(decorated.content[1]).toEqual({ type: "content", content: { type: "text", text: originalText } });
  });

  it("fills locations and clears title for read-like tools without mutating input", () => {
    const projector = createProjector();
    for (const key of ["Path", "path", "file_path", "filePath"]) {
      const item = makeToolCall({
        title: "Read File",
        rawInput: { [key]: "notes.txt" },
        locations: [],
      });

      const normalized = projector.projectItem(item);

      expect(normalized).not.toBe(item);
      expect(item.locations).toEqual([]);
      expect(item.title).toBe("Read File");
      expect(normalized).toMatchObject({
        title: null,
        locations: [{ path: path.join(dir, "notes.txt") }],
      });
    }

    const located = makeToolCall({
      title: "Read",
      rawInput: undefined,
      locations: [{ path: path.join(dir, "located.txt") }],
    });
    expect(projector.projectItem(located)).toMatchObject({
      title: null,
      locations: [{ path: path.join(dir, "located.txt") }],
    });
  });

  it("keeps the original title and reference when a read-like tool has no path", () => {
    const item = makeToolCall({
      title: "Read File",
      rawInput: {},
      locations: [],
    });

    const decorated = createProjector().projectItem(item);

    expect(decorated).toBe(item);
    if (decorated.type !== "tool_call") throw new Error("expected tool_call");
    expect(decorated.title).toBe("Read File");
    expect(decorated.locations).toEqual([]);
  });

  it("allocates the local image store lazily and disposes it", () => {
    let allocations = 0;
    let clears = 0;
    let resolveCalls = 0;
    const projector = agyAdapter.createTimelineProjector!({
      taskId: "task-1",
      cwd: dir,
      agentId: "agy",
      agentConfig: AGY_CONFIG,
      agentInfo: null,
      agentCapabilities: null,
      getLocalImageStore: () => {
        allocations += 1;
        return {
          resolve: () => {
            resolveCalls += 1;
            return null;
          },
          clear: () => {
            clears += 1;
          },
        };
      },
    });
    const plainItem = makeToolCall({
      title: "run_command",
      name: "run_command",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: "plain output" } }],
    });
    const offloadedItem = makeToolCall({
      title: "run_command",
      name: "run_command",
      kind: "execute",
      content: [
        {
          type: "content",
          content: { type: "text", text: "[Resource offloaded to file:///missing.png]" },
        },
      ],
    });

    expect(projector.projectToolCall?.(plainItem)).toBe(plainItem);
    expect(allocations).toBe(0);
    expect(resolveCalls).toBe(0);

    expect(projector.projectToolCall?.(offloadedItem)).toBe(offloadedItem);
    expect(allocations).toBe(1);
    expect(resolveCalls).toBe(1);

    projector.dispose?.();
    expect(clears).toBe(1);
  });
});
