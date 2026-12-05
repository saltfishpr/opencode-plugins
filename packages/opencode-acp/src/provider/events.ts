import { extname } from "node:path";
import type {
  ContentBlock,
  PromptResponse,
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
  UsageUpdate,
} from "@agentclientprotocol/sdk";
import type {
  JSONArray,
  JSONObject,
  JSONValue,
  LanguageModelV3FilePart,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "error", "cancelled"]);
const IMAGE_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
]);

interface TailUserPrompt {
  readonly blocks: readonly ContentBlock[];
  readonly skippedImages: {
    readonly unsupported: number;
    readonly unreadable: number;
  };
}

export function extractTailUserPrompt(prompt: LanguageModelV3Prompt, supportsImageInput: boolean): TailUserPrompt {
  let lastAssistantIndex = -1;
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    if (prompt[i]?.role === "assistant") {
      lastAssistantIndex = i;
      break;
    }
  }

  const blocks: ContentBlock[] = [];
  const skippedImages = { unsupported: 0, unreadable: 0 };

  for (let i = lastAssistantIndex + 1; i < prompt.length; i += 1) {
    const message = prompt[i];
    if (message === undefined || message.role !== "user") continue;

    for (const part of message.content) {
      if (part.type === "text") {
        if (part.text.length > 0) {
          blocks.push({ type: "text", text: part.text });
        }
        continue;
      }

      const source = part.data instanceof URL ? part.data.href : part.data;
      if (
        isImageType(readMediaType(part.mediaType)) ||
        (typeof source === "string" && /^data:\s*image(?:\/|[;,#]|$)/i.test(source))
      ) {
        if (!supportsImageInput) {
          skippedImages.unsupported += 1;
        } else {
          const image = decodeImagePart(part);
          if (image === undefined) skippedImages.unreadable += 1;
          else blocks.push(image);
        }
        continue;
      }

      const label =
        part.filename ??
        (part.data instanceof URL && part.data.protocol !== "data:"
          ? part.data.href
          : typeof source === "string" && (source.startsWith("http://") || source.startsWith("https://"))
            ? source
            : "unnamed");
      blocks.push({ type: "text", text: `[Attached file: ${label} (${part.mediaType})]` });
    }
  }

  return { blocks, skippedImages };
}

function decodeImagePart(part: LanguageModelV3FilePart): Extract<ContentBlock, { type: "image" }> | undefined {
  const declaredType = readMediaType(part.mediaType);
  const source = part.data instanceof URL ? part.data.href : part.data;
  let inlineType = "";
  let data: string;

  if (source instanceof Uint8Array) {
    if (source.byteLength === 0) return undefined;
    data = Buffer.from(source).toString("base64");
  } else {
    let payload = source;
    if (/^data:/i.test(source)) {
      const fragment = source.indexOf("#");
      const url = fragment === -1 ? source : source.slice(0, fragment);
      const comma = url.indexOf(",");
      if (comma === -1) return undefined;
      const header = url.slice(5, comma);
      if (!/;base64$/i.test(header)) return undefined;
      inlineType = readMediaType(header.slice(0, -";base64".length));
      try {
        payload = decodeURIComponent(url.slice(comma + 1));
      } catch {
        return undefined;
      }
    } else if (part.data instanceof URL) {
      return undefined;
    }

    const compact = payload.replace(/[\t\n\v\f\r ]/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined;
    const remainder = compact.length % 4;
    if (remainder === 1) return undefined;
    data = remainder === 0 || compact.endsWith("=") ? compact : compact + "=".repeat(4 - remainder);
    if (Buffer.from(data, "base64").toString("base64") !== data) return undefined;
  }

  for (const type of [declaredType, inlineType]) {
    if (type.length > 0 && type !== "*/*" && type !== "*" && !isImageType(type)) return undefined;
  }
  const declaredImage = concreteImageType(declaredType);
  const inlineImage = concreteImageType(inlineType);
  if (declaredImage !== undefined && inlineImage !== undefined && declaredImage !== inlineImage) return undefined;

  const mimeType = declaredImage ?? inlineImage ?? IMAGE_TYPES.get(extname(part.filename ?? "").toLowerCase());
  return mimeType === undefined ? undefined : { type: "image", data, mimeType };
}

function readMediaType(value: string): string {
  return (value.split(";", 1)[0] ?? "").trim().toLowerCase();
}

function isImageType(value: string): boolean {
  return value === "image" || value.startsWith("image/");
}

function concreteImageType(value: string): string | undefined {
  if (value === "image/jpg") return "image/jpeg";
  return /^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(value) ? value : undefined;
}

export interface AcpStreamMapperOptions {
  readonly onTitle?: (title: string) => void;
}

type ToolChange = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;

type ToolFields = Pick<ToolCallUpdate, "title" | "name" | "kind" | "status" | "rawInput" | "rawOutput"> & {
  content?: readonly ToolCallContent[] | null;
};

interface ActiveTool {
  toolName?: string;
  fields: ToolFields;
}

export class AcpStreamMapper {
  private readonly onTitle: ((title: string) => void) | undefined;
  private blockCounter = 0;
  private openTextId: string | undefined;
  private openReasoningId: string | undefined;
  private readonly activeTools = new Map<string, ActiveTool>();
  private readonly finishedTools = new Set<string>();
  private latestUsage: UsageUpdate | undefined;

  constructor(options?: AcpStreamMapperOptions) {
    this.onTitle = options?.onTitle;
  }

  handleUpdate(update: SessionUpdate): LanguageModelV3StreamPart[] {
    const parts: LanguageModelV3StreamPart[] = [];

    switch (update.sessionUpdate) {
      case "agent_thought_chunk": {
        if (update.content.type !== "text" || update.content.text.length === 0) return parts;
        this.closeText(parts);
        if (this.openReasoningId === undefined) {
          this.openReasoningId = `reasoning_${++this.blockCounter}`;
          parts.push({ type: "reasoning-start", id: this.openReasoningId });
        }
        parts.push({
          type: "reasoning-delta",
          id: this.openReasoningId,
          delta: update.content.text,
        });
        return parts;
      }

      case "agent_message_chunk": {
        if (update.content.type !== "text" || update.content.text.length === 0) return parts;
        this.closeReasoning(parts);
        if (this.openTextId === undefined) {
          this.openTextId = `text_${++this.blockCounter}`;
          parts.push({ type: "text-start", id: this.openTextId });
        }
        parts.push({
          type: "text-delta",
          id: this.openTextId,
          delta: update.content.text,
        });
        return parts;
      }

      case "tool_call":
      case "tool_call_update": {
        this.projectToolChange(update, parts);
        return parts;
      }

      case "usage_update": {
        this.latestUsage = update;
        return parts;
      }

      case "session_info_update": {
        if (typeof update.title === "string" && update.title.trim().length > 0) {
          this.onTitle?.(update.title);
        }
        return parts;
      }

      default:
        return parts;
    }
  }

  finish(response: PromptResponse): LanguageModelV3StreamPart[] {
    const parts: LanguageModelV3StreamPart[] = [];
    this.closeOpenBlocks(parts);
    this.finishUnconfirmedNativeTools(parts);

    const finishReason: LanguageModelV3FinishReason = {
      unified: response.stopReason === "max_tokens" ? "length" : "stop",
      raw: response.stopReason,
    };

    parts.push({
      type: "finish",
      finishReason,
      usage: mapUsage(response, this.latestUsage),
    });
    this.clear();
    return parts;
  }

  clear(): void {
    this.openTextId = undefined;
    this.openReasoningId = undefined;
    this.activeTools.clear();
    this.finishedTools.clear();
    this.latestUsage = undefined;
  }

  private projectToolChange(update: ToolChange, parts: LanguageModelV3StreamPart[]): void {
    const { toolCallId } = update;
    if (this.finishedTools.has(toolCallId)) return;

    let tool = this.activeTools.get(toolCallId);
    if (tool === undefined) {
      tool = { fields: {} };
      this.activeTools.set(toolCallId, tool);
    }
    const { fields } = tool;
    const isCall = update.sessionUpdate === "tool_call";
    const isFirstCall = tool.toolName === undefined;
    const frozen = isFirstCall && isTerminalToolStatus(fields.status);
    if (frozen && !isCall) return;

    if (update.title !== undefined && (!frozen || fields.title === undefined)) fields.title = update.title;
    if (update.name !== undefined && (!frozen || fields.name === undefined)) fields.name = update.name;
    if (update.kind !== undefined && (!frozen || fields.kind === undefined)) fields.kind = update.kind;
    if (Object.hasOwn(update, "rawInput") && (!frozen || fields.rawInput === undefined)) {
      fields.rawInput = update.rawInput;
    }
    if (!frozen) {
      if (update.status !== undefined) fields.status = update.status;
      if (Object.hasOwn(update, "rawOutput")) fields.rawOutput = update.rawOutput;
      if (isCall && isFirstCall ? (update.content?.length ?? 0) > 0 : Object.hasOwn(update, "content")) {
        fields.content = update.content;
      }
    }

    if (isCall && isFirstCall) {
      this.closeOpenBlocks(parts);
      const toolName = `acp_${sanitizeToolName(fields.name ?? fields.kind ?? fields.title)}`;
      const input = stringifyToolInput(fields.rawInput);
      tool.toolName = toolName;

      parts.push(
        {
          type: "tool-input-start",
          id: toolCallId,
          toolName,
          providerExecuted: true,
          ...(fields.title ? { title: fields.title } : {}),
        },
        { type: "tool-input-delta", id: toolCallId, delta: input },
        { type: "tool-input-end", id: toolCallId },
        { type: "tool-call", toolCallId, toolName, input, providerExecuted: true },
      );
    }

    if (tool.toolName === undefined || !isTerminalToolStatus(fields.status)) return;
    this.closeOpenBlocks(parts);
    parts.push({
      type: "tool-result",
      toolCallId,
      toolName: tool.toolName,
      result: extractToolResult(fields.rawOutput, fields.content, fields.status),
      isError: fields.status !== "completed",
    });
    this.activeTools.delete(toolCallId);
    this.finishedTools.add(toolCallId);
  }

  private closeText(parts: LanguageModelV3StreamPart[]): void {
    if (this.openTextId === undefined) return;
    parts.push({ type: "text-end", id: this.openTextId });
    this.openTextId = undefined;
  }

  private closeReasoning(parts: LanguageModelV3StreamPart[]): void {
    if (this.openReasoningId === undefined) return;
    parts.push({ type: "reasoning-end", id: this.openReasoningId });
    this.openReasoningId = undefined;
  }

  private closeOpenBlocks(parts: LanguageModelV3StreamPart[]): void {
    this.closeText(parts);
    this.closeReasoning(parts);
  }

  private finishUnconfirmedNativeTools(parts: LanguageModelV3StreamPart[]): void {
    for (const [toolCallId, { toolName }] of this.activeTools) {
      if (toolName === undefined) continue;
      parts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        result: { error: "Tool call did not complete before turn ended." },
        isError: true,
      });
    }
  }
}

function isTerminalToolStatus(status: string | null | undefined): status is string {
  return typeof status === "string" && TERMINAL_TOOL_STATUSES.has(status);
}

function sanitizeToolName(raw: string | null | undefined): string {
  if (raw === undefined || raw === null) return "tool";
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "tool";
}

function stringifyToolInput(rawInput: unknown): string {
  try {
    return JSON.stringify(rawInput ?? {}) ?? "{}";
  } catch {
    return "{}";
  }
}

function extractToolResult(
  rawOutput: unknown,
  content: readonly ToolCallContent[] | null | undefined,
  status: string,
): NonNullable<JSONValue> {
  if (rawOutput !== undefined && rawOutput !== null) {
    const normalized = toJsonValue(rawOutput);
    if (normalized !== null) return normalized;
  }

  const text = extractToolContentText(content);
  if (text.length > 0) return text;

  return status !== "completed" ? { error: `Tool call ${status}.` } : { status };
}

function extractToolContentText(content: readonly ToolCallContent[] | null | undefined): string {
  if (content === undefined || content === null || content.length === 0) return "";
  const chunks: string[] = [];

  for (const item of content) {
    switch (item.type) {
      case "content": {
        if (item.content.type === "text" && item.content.text.length > 0) {
          chunks.push(item.content.text);
        } else if (item.content.type === "resource_link") {
          chunks.push(`[Resource: ${item.content.name} (${item.content.uri})]`);
        }
        break;
      }
      case "diff": {
        chunks.push(`Modified ${item.path}`);
        break;
      }
      case "terminal": {
        chunks.push(`[Terminal: ${item.terminalId}]`);
        break;
      }
      case "session": {
        chunks.push(`[Session: ${item.sessionId}]`);
        break;
      }
    }
  }

  return chunks.join("\n");
}

function toJsonValue(value: unknown): JSONValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) {
    const result: JSONArray = value.map((item) => toJsonValue(item));
    return result;
  }
  if (typeof value === "object") {
    const result: JSONObject = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        result[key] = toJsonValue(entry);
      }
    }
    return result;
  }
  return String(value);
}

interface PromptResponseUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
  readonly thoughtTokens?: number | null;
  readonly cachedReadTokens?: number | null;
  readonly cachedWriteTokens?: number | null;
}

function readPromptResponseUsage(response: PromptResponse): PromptResponseUsage | undefined {
  if (!("usage" in response)) return undefined;
  const candidate = (response as { usage?: unknown }).usage;
  if (candidate === null || typeof candidate !== "object") return undefined;

  const record = candidate as Record<string, unknown>;
  if (typeof record["inputTokens"] !== "number" || typeof record["outputTokens"] !== "number") {
    return undefined;
  }

  return {
    inputTokens: record["inputTokens"],
    outputTokens: record["outputTokens"],
    totalTokens: typeof record["totalTokens"] === "number" ? record["totalTokens"] : undefined,
    thoughtTokens: typeof record["thoughtTokens"] === "number" ? record["thoughtTokens"] : null,
    cachedReadTokens: typeof record["cachedReadTokens"] === "number" ? record["cachedReadTokens"] : null,
    cachedWriteTokens: typeof record["cachedWriteTokens"] === "number" ? record["cachedWriteTokens"] : null,
  };
}

function mapUsage(response: PromptResponse, latestUsage: UsageUpdate | undefined): LanguageModelV3Usage {
  const usage = readPromptResponseUsage(response);
  if (usage !== undefined) {
    const cacheRead = usage.cachedReadTokens ?? undefined;
    const cacheWrite = usage.cachedWriteTokens ?? undefined;
    const noCache = cacheRead !== undefined ? Math.max(0, usage.inputTokens - cacheRead) : usage.inputTokens;
    const reasoning = usage.thoughtTokens ?? undefined;
    const text = reasoning !== undefined ? Math.max(0, usage.outputTokens - reasoning) : usage.outputTokens;

    return {
      inputTokens: {
        total: usage.inputTokens,
        noCache,
        cacheRead,
        cacheWrite,
      },
      outputTokens: {
        total: usage.outputTokens,
        text,
        reasoning,
      },
    };
  }

  if (latestUsage !== undefined) {
    return {
      inputTokens: {
        total: latestUsage.used,
        noCache: latestUsage.used,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: 0,
        text: 0,
        reasoning: undefined,
      },
    };
  }

  return {
    inputTokens: {
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: undefined,
      text: undefined,
      reasoning: undefined,
    },
  };
}
