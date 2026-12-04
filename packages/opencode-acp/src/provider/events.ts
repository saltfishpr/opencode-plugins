import type {
  ContentBlock,
  PromptResponse,
  SessionUpdate,
  ToolCallContent,
  UsageUpdate,
} from "@agentclientprotocol/sdk";
import type {
  JSONArray,
  JSONObject,
  JSONValue,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type { PromptInput } from "../acp/index.js";

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "error", "cancelled"]);

export function extractTailUserPrompt(prompt: LanguageModelV3Prompt): PromptInput {
  let lastAssistantIndex = -1;
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    if (prompt[i]?.role === "assistant") {
      lastAssistantIndex = i;
      break;
    }
  }

  const blocks: ContentBlock[] = [];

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

      if (part.mediaType.startsWith("image/")) {
        if (part.data instanceof Uint8Array) {
          blocks.push({
            type: "image",
            data: Buffer.from(part.data).toString("base64"),
            mimeType: part.mediaType,
          });
          continue;
        }
        if (typeof part.data === "string") {
          if (part.data.startsWith("data:")) {
            const comma = part.data.indexOf(",");
            const data = comma >= 0 ? part.data.slice(comma + 1) : part.data;
            blocks.push({ type: "image", data, mimeType: part.mediaType });
            continue;
          }
          if (!part.data.startsWith("http://") && !part.data.startsWith("https://")) {
            blocks.push({ type: "image", data: part.data, mimeType: part.mediaType });
            continue;
          }
        }
      }

      const label =
        part.filename ??
        (part.data instanceof URL
          ? part.data.toString()
          : typeof part.data === "string" && (part.data.startsWith("http://") || part.data.startsWith("https://"))
            ? part.data
            : "unnamed");
      blocks.push({ type: "text", text: `[Attached file: ${label} (${part.mediaType})]` });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

export interface AcpStreamMapperOptions {
  readonly onTitle?: (title: string) => void;
}

export class AcpStreamMapper {
  private readonly onTitle: ((title: string) => void) | undefined;
  private blockCounter = 0;
  private openTextId: string | undefined;
  private openReasoningId: string | undefined;
  private readonly activeTools = new Map<string, { readonly toolName: string }>();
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

      case "tool_call": {
        this.closeOpenBlocks(parts);
        const toolName = `acp_${sanitizeToolName(update.name ?? update.kind ?? update.title)}`;
        const inputJson = stringifyToolInput(update.rawInput);
        this.activeTools.set(update.toolCallId, { toolName });

        parts.push({
          type: "tool-input-start",
          id: update.toolCallId,
          toolName,
          providerExecuted: true,
          ...(update.title.length > 0 ? { title: update.title } : {}),
        });
        parts.push({
          type: "tool-input-delta",
          id: update.toolCallId,
          delta: inputJson,
        });
        parts.push({
          type: "tool-input-end",
          id: update.toolCallId,
        });
        parts.push({
          type: "tool-call",
          toolCallId: update.toolCallId,
          toolName,
          input: inputJson,
          providerExecuted: true,
        });

        if (isTerminalToolStatus(update.status)) {
          parts.push({
            type: "tool-result",
            toolCallId: update.toolCallId,
            toolName,
            result: extractToolResult(update.rawOutput, update.content, update.status),
            isError: update.status !== "completed",
          });
          this.activeTools.delete(update.toolCallId);
        }
        return parts;
      }

      case "tool_call_update": {
        if (!isTerminalToolStatus(update.status)) return parts;
        const active = this.activeTools.get(update.toolCallId);
        if (active === undefined) return parts;

        this.closeOpenBlocks(parts);
        parts.push({
          type: "tool-result",
          toolCallId: update.toolCallId,
          toolName: active.toolName,
          result: extractToolResult(update.rawOutput, update.content, update.status),
          isError: update.status !== "completed",
        });
        this.activeTools.delete(update.toolCallId);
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

    return parts;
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
      parts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        result: { error: "Tool call did not complete before turn ended." },
        isError: true,
      });
    }
    this.activeTools.clear();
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
