import type { AgentCapabilities, Implementation } from "@agentclientprotocol/sdk";

import type { TimelineItem, TimelineToolCallItem } from "../../acp/index.js";
import type { AgentConfig } from "../../config.js";

export interface AgentMatchContext {
  readonly agentId: string;
  readonly agentConfig?: AgentConfig;
  readonly agentInfo: Implementation | null;
  readonly agentCapabilities: AgentCapabilities | null;
}

export interface ResolvedLocalImage {
  readonly path: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly bytes: number;
}

export interface LocalImageStore {
  resolve(inputPath: string): ResolvedLocalImage | null;
  clear(): void;
}

export interface AdapterSessionInput extends AgentMatchContext {
  readonly taskId: string;
  readonly cwd: string;
}

export interface AdapterSessionContext extends AdapterSessionInput {
  getLocalImageStore(): LocalImageStore;
}

export interface TimelineProjector {
  projectToolCall?(item: TimelineToolCallItem): TimelineToolCallItem;
  dispose?(): void;
}

export interface AgentAdapterMatchSpec {
  readonly agentInfoNames?: readonly string[];
  readonly commands?: readonly string[];
  readonly agentIds?: readonly string[];
}

export interface AgentAdapter {
  readonly id: string;
  readonly match: AgentAdapterMatchSpec;
  matches?(ctx: AgentMatchContext): boolean;
  createTimelineProjector?(ctx: AdapterSessionContext): TimelineProjector;
}

export interface ResolvedTimelineProjector {
  readonly adapterId: string | null;
  readonly isNoop: boolean;
  projectItem(item: TimelineItem): TimelineItem;
  dispose(): void;
}
