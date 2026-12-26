import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolCallContent } from "@agentclientprotocol/sdk";

import type { TimelineToolCallItem } from "../../acp/index.js";
import type {
  AdapterSessionContext,
  AgentAdapter,
  LocalImageStore,
  ResolvedLocalImage,
  TimelineProjector,
} from "./types.js";

interface ToolImageRef {
  readonly path: string;
  readonly source: "read-input" | "offloaded-resource";
}

const READ_TOOL_NAMES = new Set(["read", "read_file"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const READ_INPUT_PATH_KEYS = ["Path", "path", "file_path", "filePath"] as const;
const OFFLOADED_RESOURCE_PATTERN = /\[Resource offloaded to (file:\/\/[^\]]+)\]/g;
const IMAGE_MENTION_PATTERN = /(?:image\/[a-z0-9.+-]+|binary\s+image)/i;
const READ_IMAGE_PLACEHOLDER_PREFIX = "Showing binary file of type image/";

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isReadLikeTool(item: TimelineToolCallItem): boolean {
  if (item.kind === "read") return true;
  const name = item.name?.trim().toLowerCase();
  return name !== undefined && READ_TOOL_NAMES.has(name);
}

function readInputPath(item: TimelineToolCallItem): string | undefined {
  const record = readRecord(item.rawInput);
  if (record !== undefined) {
    for (const key of READ_INPUT_PATH_KEYS) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  const location = item.locations[0];
  if (location !== undefined && location.path.length > 0) return location.path;
  return undefined;
}

function collectToolText(item: TimelineToolCallItem): string[] {
  const texts: string[] = [];
  for (const entry of item.content) {
    if (entry.type === "content" && entry.content.type === "text") {
      texts.push(entry.content.text);
    }
  }
  if (typeof item.rawOutput === "string") {
    texts.push(item.rawOutput);
  }
  return texts;
}

function extractToolImageRefs(item: TimelineToolCallItem): ToolImageRef[] {
  const refs: ToolImageRef[] = [];
  const texts = collectToolText(item);

  if (isReadLikeTool(item)) {
    const path = readInputPath(item);
    if (path !== undefined) {
      const imageExtension = IMAGE_EXTENSIONS.has(extname(path).toLowerCase());
      const mentionsImage = texts.some((text) => IMAGE_MENTION_PATTERN.test(text));
      if (imageExtension || mentionsImage) {
        refs.push({ path, source: "read-input" });
      }
    }
  }

  for (const text of texts) {
    OFFLOADED_RESOURCE_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(OFFLOADED_RESOURCE_PATTERN)) {
      const url = match[1]?.trim();
      if (url === undefined || url.length === 0) continue;
      try {
        refs.push({ path: fileURLToPath(url), source: "offloaded-resource" });
      } catch {
        // Ignore malformed file URLs in tool output.
      }
    }
  }

  return refs;
}

function hasProtocolImage(content: readonly ToolCallContent[]): boolean {
  return content.some(
    (entry) => entry.type === "content" && entry.content.type === "image" && entry.content.data.length > 0,
  );
}

function isReadImagePlaceholder(entry: ToolCallContent): boolean {
  return (
    entry.type === "content" &&
    entry.content.type === "text" &&
    entry.content.text.trimStart().startsWith(READ_IMAGE_PLACEHOLDER_PREFIX)
  );
}

function toImageEntry(image: ResolvedLocalImage): ToolCallContent {
  return {
    type: "content",
    content: {
      type: "image",
      data: image.base64,
      mimeType: image.mimeType,
      uri: image.path,
    },
  };
}

function normalizeReadToolCall(item: TimelineToolCallItem, cwd: string): TimelineToolCallItem {
  if (!isReadLikeTool(item)) return item;

  let next = item;
  const path = readInputPath(item);
  if (item.locations.length === 0 && path !== undefined) {
    next = { ...item, locations: [{ path: resolve(cwd, path) }] };
  }

  const hasTargetPath = next.locations.some((location) => location.path.length > 0);
  if (hasTargetPath && next.title !== null) {
    next = { ...next, title: null };
  }
  return next;
}

function projectToolCallImages(
  item: TimelineToolCallItem,
  getLocalImageStore: () => LocalImageStore,
): TimelineToolCallItem {
  if (hasProtocolImage(item.content)) return item;

  const refs = extractToolImageRefs(item);
  if (refs.length === 0) return item;

  const store = getLocalImageStore();
  const resolved: Array<{ ref: ToolImageRef; image: ResolvedLocalImage }> = [];
  const seenPaths = new Set<string>();
  for (const ref of refs) {
    const image = store.resolve(ref.path);
    if (image === null || seenPaths.has(image.path)) continue;
    seenPaths.add(image.path);
    resolved.push({ ref, image });
  }
  if (resolved.length === 0) return item;

  const placeholderIndex = item.content.findIndex(isReadImagePlaceholder);
  const readImage = resolved.find((entry) => entry.ref.source === "read-input")?.image;
  const replacePlaceholder = placeholderIndex >= 0 && readImage !== undefined;

  const leading: ToolCallContent[] = [];
  const emittedPaths = new Set<string>();
  if (readImage !== undefined && !replacePlaceholder && !emittedPaths.has(readImage.path)) {
    leading.push(toImageEntry(readImage));
    emittedPaths.add(readImage.path);
  }
  for (const entry of resolved) {
    if (entry.ref.source !== "offloaded-resource") continue;
    if (emittedPaths.has(entry.image.path)) continue;
    if (replacePlaceholder && readImage !== undefined && entry.image.path === readImage.path) continue;
    leading.push(toImageEntry(entry.image));
    emittedPaths.add(entry.image.path);
  }

  const content: ToolCallContent[] = [];
  for (let index = 0; index < item.content.length; index += 1) {
    const entry = item.content[index]!;
    if (replacePlaceholder && index === placeholderIndex && readImage !== undefined) {
      if (!emittedPaths.has(readImage.path)) {
        content.push(toImageEntry(readImage));
        emittedPaths.add(readImage.path);
      }
      continue;
    }
    content.push(entry);
  }

  if (emittedPaths.size === 0) return item;
  return { ...item, content: [...leading, ...content] };
}

export const agyAdapter: AgentAdapter = {
  id: "agy",
  match: {
    agentInfoNames: ["Antigravity ACP Server", "agy"],
    commands: ["agy"],
    agentIds: ["agy"],
  },
  createTimelineProjector(ctx: AdapterSessionContext): TimelineProjector {
    let store: LocalImageStore | undefined;
    const getLocalImageStore = (): LocalImageStore => {
      if (store === undefined) {
        store = ctx.getLocalImageStore();
      }
      return store;
    };

    return {
      projectToolCall(item: TimelineToolCallItem): TimelineToolCallItem {
        const normalized = normalizeReadToolCall(item, ctx.cwd);
        return projectToolCallImages(normalized, getLocalImageStore);
      },
      dispose(): void {
        store?.clear();
      },
    };
  },
};
