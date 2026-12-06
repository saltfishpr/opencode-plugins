import type {
  AvailableCommand,
  ContentBlock,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StateUpdate,
  SubagentSessionCapabilities,
} from "@agentclientprotocol/sdk";

import type {
  ConfigOption,
  SessionLifecycle,
  SessionStatusSnapshot,
  TimelineEvent,
  UsageSnapshot,
} from "../types/public.js";
import { normalizeConfigOptions } from "./config.js";
import { TimelineState } from "./timeline.js";

export interface SubagentMeta {
  sessionId: string;
  title: string | null;
  description: string | null;
  reportedCwd: string | null;
  reportedAdditionalDirectories: string[] | null;
  capabilities: SubagentSessionCapabilities | null;
  state: StateUpdate | null;
}

export interface SessionStateInit {
  sessionId: string;
  kind: "root" | "subagent";
  parent: SessionState | null;
  cwd: string;
  additionalDirectories: string[];
  replaying?: boolean;
}

export class SessionState {
  readonly sessionId: string;
  readonly kind: "root" | "subagent";
  readonly parent: SessionState | null;
  readonly rootCwd: string;
  readonly rootAdditionalDirectories: string[];

  lifecycle: SessionLifecycle = "active";
  reportedCwd: string | null;
  reportedAdditionalDirectories: string[] | null;

  title: string | null = null;
  updatedAt: string | null = null;

  hasConfigOptions = false;
  configOptions: ConfigOption[] = [];
  modes: SessionModeState | null = null;

  availableCommands: AvailableCommand[] = [];
  usage: UsageSnapshot | null = null;
  subagents = new Map<string, SubagentMeta>();

  isPrompting = false;
  agentStatus: SessionStatusSnapshot | null = null;

  readonly timeline = new TimelineState();

  loading = false;
  replaying: boolean;
  replaySnapshotDirty = false;
  replayHadTimelineUpdates = false;
  pendingStateUpdates: SessionUpdate[] = [];

  revision = 0;

  constructor(init: SessionStateInit) {
    this.sessionId = init.sessionId;
    this.kind = init.kind;
    this.parent = init.parent;
    this.rootCwd = init.cwd;
    this.rootAdditionalDirectories = [...init.additionalDirectories];
    this.reportedCwd = init.kind === "root" ? init.cwd : null;
    this.reportedAdditionalDirectories = init.kind === "root" ? [...init.additionalDirectories] : null;
    this.replaying = init.replaying === true;
  }

  get timelineRevision(): number {
    return this.timeline.revision;
  }

  touch(): void {
    this.revision += 1;
  }

  beginPrompt(content: readonly ContentBlock[]): TimelineEvent {
    this.isPrompting = true;
    this.touch();
    return this.timeline.beginPrompt(content);
  }

  endPrompt(failed = false): TimelineEvent[] {
    this.isPrompting = false;
    this.touch();
    return this.timeline.endPrompt(failed);
  }

  finishLoading(
    configOptions: readonly SessionConfigOption[] | null | undefined,
    modes: SessionModeState | null | undefined,
  ): SessionUpdate[] {
    this.hasConfigOptions = configOptions != null;
    this.configOptions = normalizeConfigOptions(configOptions);
    this.modes = modes ?? null;
    this.loading = false;

    const deferred = this.pendingStateUpdates;
    this.pendingStateUpdates = [];
    return deferred;
  }

  effectiveCwd(): string {
    if (this.reportedCwd !== null) {
      return this.reportedCwd;
    }
    if (this.parent) {
      return this.parent.effectiveCwd();
    }
    return this.rootCwd;
  }

  effectiveAdditionalDirectories(): string[] {
    if (this.reportedAdditionalDirectories !== null) {
      return [...this.reportedAdditionalDirectories];
    }
    if (this.parent) {
      return this.parent.effectiveAdditionalDirectories();
    }
    return [...this.rootAdditionalDirectories];
  }
}
