import type {
  AgentCapabilities,
  AudioContent,
  ContentBlock,
  EmbeddedResource,
  ImageContent,
  ResourceLink,
  SystemPrompt,
} from "@agentclientprotocol/sdk";

import { AcpInvalidArgumentError, AcpUnsupportedContentError } from "../errors.js";
import type { PromptInput } from "../types/public.js";

export function normalizePrompt(input: PromptInput): ContentBlock[] {
  if (typeof input === "string") {
    return [{ type: "text", text: input }];
  }
  if (Array.isArray(input)) {
    return [...(input as readonly ContentBlock[])];
  }
  return [input as ContentBlock];
}

export function validatePromptContent(blocks: readonly ContentBlock[], capabilities: AgentCapabilities | null): void {
  if (blocks.length === 0) {
    throw new AcpInvalidArgumentError("Prompt must contain at least one content block");
  }

  for (const block of blocks) {
    switch (block.type) {
      case "text":
      case "resource_link":
        break;
      case "image":
        if (!capabilities?.promptCapabilities?.image) {
          throw new AcpUnsupportedContentError("image", "promptCapabilities.image");
        }
        break;
      case "audio":
        if (!capabilities?.promptCapabilities?.audio) {
          throw new AcpUnsupportedContentError("audio", "promptCapabilities.audio");
        }
        break;
      case "resource":
        if (!capabilities?.promptCapabilities?.embeddedContext) {
          throw new AcpUnsupportedContentError("resource", "promptCapabilities.embeddedContext");
        }
        break;
      default:
        throw new AcpUnsupportedContentError(
          String((block as { type?: unknown }).type),
          "a content block type supported by this client",
        );
    }
  }
}

export function validateSystemPrompt(systemPrompt: SystemPrompt | undefined): void {
  if (!systemPrompt) {
    return;
  }
  if (systemPrompt.content.length === 0) {
    throw new AcpInvalidArgumentError("systemPrompt.content must not be empty");
  }
  for (const block of systemPrompt.content) {
    if (block.type !== "text") {
      throw new AcpInvalidArgumentError(`systemPrompt only supports text content blocks, received "${block.type}"`);
    }
  }
}

type TextContentBlock = Extract<ContentBlock, { type: "text" }>;

function hasTextBlockMetadata(block: TextContentBlock): boolean {
  return block.annotations != null || block._meta != null;
}

/**
 * 将增量内容块追加到可变内容列表：仅当新块与末尾块均为无 annotations、无 _meta 的纯文本块时原地合并，
 * 否则按到达顺序追加为独立块。返回本次增量纯文本（非文本块返回 null）。
 */
export function appendContentBlock(target: ContentBlock[], block: ContentBlock): string | null {
  if (block.type !== "text") {
    target.push(block);
    return null;
  }

  if (!hasTextBlockMetadata(block)) {
    const last = target[target.length - 1];
    if (last !== undefined && last.type === "text" && !hasTextBlockMetadata(last)) {
      last.text += block.text;
    } else {
      // 拷贝为内部自持对象，避免后续原地拼接篡改调用方或事件中透出的 block 引用。
      target.push({ type: "text", text: block.text });
    }
    return block.text;
  }

  target.push(block);
  return block.text;
}

/**
 * 克隆内容块数组并对所有文本块做浅拷贝，防止后续流式原地拼接污染已发布的不可变快照。
 */
export function cloneContentBlocks(blocks: readonly ContentBlock[]): ContentBlock[] {
  return blocks.map((block) => (block.type === "text" ? { ...block } : block));
}

export function extractContentText(blocks: readonly ContentBlock[]): string {
  let text = "";
  for (const block of blocks) {
    if (block.type === "text") {
      text += block.text;
    }
  }
  return text;
}

export const content = {
  text(text: string): ContentBlock {
    return { type: "text", text };
  },

  resourceLink(link: Omit<ResourceLink, "type">): ContentBlock {
    return { type: "resource_link", ...link };
  },

  image(image: Omit<ImageContent, "type">): ContentBlock {
    return { type: "image", ...image };
  },

  audio(audio: Omit<AudioContent, "type">): ContentBlock {
    return { type: "audio", ...audio };
  },

  resource(resource: Omit<EmbeddedResource, "type">): ContentBlock {
    return { type: "resource", ...resource };
  },
};
