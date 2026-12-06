import type {
  PromptResponse,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  SetSessionConfigOptionRequest,
} from "@agentclientprotocol/sdk";

import type { AcpClient } from "../client/client.js";
import {
  AcpCancelledError,
  AcpError,
  AcpInvalidArgumentError,
  AcpReadOnlySessionError,
  AcpSessionBusyError,
  AcpUnknownConfigOptionError,
  AcpUnsupportedCapabilityError,
  mapRequestError,
} from "../errors.js";
import { TypedEmitter } from "../events.js";
import { M } from "../methods.js";
import type {
  ConfigOption,
  PromptInput,
  SessionCloseInfo,
  SessionEvent,
  SessionExperimentalApi,
  SessionSnapshot,
  SessionStatus,
  SessionStatusSnapshot,
  TimelineItem,
  TimelineSnapshot,
} from "../types/public.js";
import { deferred, type Deferred } from "../util.js";
import { findSelectOptionByCategory, normalizeConfigOptions } from "./config.js";
import { normalizePrompt, validatePromptContent } from "./content.js";
import { applyUpdateToState } from "./reducers.js";
import { buildSessionSnapshot } from "./snapshot.js";
import { SessionState } from "./state.js";

interface LoadingResponse {
  configOptions?: SessionConfigOption[] | null;
  modes?: SessionModeState | null;
}

export class AcpSession {
  readonly sessionId: string;
  readonly parentSessionId: string | null;
  readonly kind: "root" | "subagent";

  private readonly emitter: TypedEmitter<SessionEvent>;
  private readonly closedDeferred: Deferred<SessionCloseInfo>;
  private closedResolved = false;
  private snapshotCache: {
    revision: number;
    clientReady: boolean;
    canCloseCap: boolean;
    snapshot: SessionSnapshot;
  } | null = null;
  readonly closed: Promise<SessionCloseInfo>;
  readonly experimental: SessionExperimentalApi | null;

  /** @internal */
  constructor(
    private readonly client: AcpClient,
    readonly state: SessionState,
  ) {
    this.sessionId = state.sessionId;
    this.parentSessionId = state.parent?.sessionId ?? null;
    this.kind = state.kind;
    this.emitter = new TypedEmitter((error) => this.client.reportListenerError(error));
    this.closedDeferred = deferred<SessionCloseInfo>();
    this.closed = this.closedDeferred.promise;
    this.experimental = this.client.experimental
      ? {
          protocol: "unstable",
          status: () => this.client.getSessionStatusUnstable(this.sessionId),
          getStartupOptions: () =>
            this.client.getSessionOptionsUnstable({
              cwd: this.state.effectiveCwd(),
              additionalDirectories: this.state.effectiveAdditionalDirectories(),
              sessionId: this.sessionId,
            }),
          setTitle: (title) => this.client.setSessionTitleUnstable(this.sessionId, title),
        }
      : null;
  }

  getSnapshot(): SessionSnapshot {
    const revision = this.state.revision;
    const clientReady = this.client.isReady();
    const canCloseCap = Boolean(this.client.agentCapabilities?.sessionCapabilities?.close);
    if (
      this.snapshotCache !== null &&
      this.snapshotCache.revision === revision &&
      this.snapshotCache.clientReady === clientReady &&
      this.snapshotCache.canCloseCap === canCloseCap
    ) {
      return this.snapshotCache.snapshot;
    }
    const snapshot = buildSessionSnapshot(this.state, clientReady, canCloseCap);
    this.snapshotCache = { revision, clientReady, canCloseCap, snapshot };
    return snapshot;
  }

  /**
   * 返回当前会话按 `seq` 升序排列的只读时间线快照。
   * 注意：通过 `resumeSession()` 恢复的会话仅包含恢复后的增量，不含完整历史。
   */
  getTimeline(): TimelineSnapshot {
    return this.state.timeline.getSnapshot(this.sessionId);
  }

  /**
   * 按唯一序号 `seq` 以 O(1) 返回单条时间线条目的最新只读快照。
   */
  getTimelineItem(seq: number): TimelineItem | undefined {
    return this.state.timeline.getItem(seq);
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    return this.emitter.subscribe(listener);
  }

  async prompt(input: PromptInput, options?: { signal?: AbortSignal }): Promise<PromptResponse> {
    this.assertRoot("prompt");
    if (this.state.lifecycle !== "active") {
      throw new AcpSessionBusyError(`Session "${this.sessionId}" is ${this.state.lifecycle}, not active`);
    }
    if (this.state.isPrompting) {
      throw new AcpSessionBusyError(`Session "${this.sessionId}" is already prompting`);
    }
    if (!this.client.isReady()) {
      throw new AcpSessionBusyError("ACP client is not ready");
    }
    if (options?.signal?.aborted) {
      throw new AcpCancelledError();
    }

    const blocks = normalizePrompt(input);
    validatePromptContent(blocks, this.client.agentCapabilities);

    const appendEvent = this.state.beginPrompt(blocks);
    this.invalidate();
    this.emitter.emit({ type: "prompt-start", content: [...blocks] });
    this.emitter.emit(appendEvent);
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });

    const onAbort = (): void => {
      void this.cancel().catch((error) => this.emitError(mapRequestError("session/cancel", error)));
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await this.client.requestAgent(M.sessionPrompt, {
        sessionId: this.sessionId,
        prompt: blocks,
      });
      const timelineEvents = this.state.endPrompt(false);
      this.invalidate();
      for (const event of timelineEvents) {
        this.emitter.emit(event);
      }
      this.emitter.emit({ type: "snapshot", revision: this.state.revision });
      this.emitter.emit({ type: "prompt-end", response });
      return response;
    } catch (error) {
      const mapped = mapRequestError("session/prompt", error);
      const timelineEvents = this.state.endPrompt(true);
      this.invalidate();
      for (const event of timelineEvents) {
        this.emitter.emit(event);
      }
      this.emitter.emit({ type: "snapshot", revision: this.state.revision });
      this.emitError(mapped);
      throw mapped;
    } finally {
      options?.signal?.removeEventListener("abort", onAbort);
    }
  }

  async cancel(): Promise<void> {
    if (this.kind === "subagent") {
      const capabilities = this.state.parent?.subagents.get(this.sessionId)?.capabilities;
      if (!capabilities?.cancel) {
        throw new AcpReadOnlySessionError("cancel");
      }
    }
    await this.client.notifyAgent(M.sessionCancel, { sessionId: this.sessionId });
  }

  async setMode(modeId: string): Promise<void> {
    this.assertWritable("setMode");

    if (this.state.hasConfigOptions) {
      const option = findSelectOptionByCategory(this.state.configOptions, "mode");
      if (!option) {
        throw new AcpUnsupportedCapabilityError("a mode config option");
      }
      await this.setConfigOption(option.id, modeId);
      return;
    }

    if (!this.state.modes) {
      throw new AcpUnsupportedCapabilityError("session modes");
    }

    const previous = this.state.modes.currentModeId;
    this.state.modes = { ...this.state.modes, currentModeId: modeId };
    this.state.touch();
    this.invalidate();
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    this.emitSynthetic({
      sessionUpdate: "current_mode_update",
      currentModeId: modeId,
    });

    try {
      await this.client.requestAgent(M.sessionSetMode, {
        sessionId: this.sessionId,
        modeId,
      });
    } catch (error) {
      if (this.state.modes) {
        this.state.modes = { ...this.state.modes, currentModeId: previous };
        this.state.touch();
        this.invalidate();
        this.emitter.emit({ type: "snapshot", revision: this.state.revision });
        this.emitSynthetic({
          sessionUpdate: "current_mode_update",
          currentModeId: previous,
        });
      }
      throw mapRequestError("session/set_mode", error);
    }
  }

  async setModel(modelId: string): Promise<void> {
    this.assertWritable("setModel");
    const option = findSelectOptionByCategory(this.state.configOptions, "model");
    if (!option) {
      throw new AcpUnsupportedCapabilityError("a model config option");
    }
    await this.setConfigOption(option.id, modelId);
  }

  async setThoughtLevel(thoughtLevel: string): Promise<void> {
    this.assertWritable("setThoughtLevel");
    const option = findSelectOptionByCategory(this.state.configOptions, "thought_level");
    if (!option) {
      throw new AcpUnsupportedCapabilityError("a thought_level config option");
    }
    await this.setConfigOption(option.id, thoughtLevel);
  }

  async setConfigOption(configId: string, value: string | boolean): Promise<readonly ConfigOption[]> {
    this.assertWritable("setConfigOption");
    const option = this.state.configOptions.find((entry) => entry.id === configId);
    if (!option) {
      throw new AcpUnknownConfigOptionError(configId);
    }

    let params: SetSessionConfigOptionRequest;

    if (option.type === "boolean") {
      if (typeof value !== "boolean") {
        throw new AcpInvalidArgumentError(`Config option "${configId}" expects a boolean value`);
      }
      params = { sessionId: this.sessionId, configId, type: "boolean", value };
    } else {
      if (typeof value !== "string") {
        throw new AcpInvalidArgumentError(`Config option "${configId}" expects a string value`);
      }
      if (!option.options.some((entry) => entry.value === value)) {
        throw new AcpInvalidArgumentError(`Config option "${configId}" has no value "${value}"`);
      }
      params = { sessionId: this.sessionId, configId, value };
    }

    const response = await this.client.requestAgent(M.sessionSetConfigOption, params);
    this.state.hasConfigOptions = true;
    this.state.configOptions = normalizeConfigOptions(response.configOptions);
    this.state.touch();
    this.invalidate();
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    this.emitSynthetic({
      sessionUpdate: "config_option_update",
      configOptions: response.configOptions,
    });
    return [...this.state.configOptions];
  }

  async close(): Promise<void> {
    this.assertRoot("close");
    if (this.closedResolved) {
      return;
    }
    await this.client.closeSession(this.sessionId);
  }

  async delete(): Promise<void> {
    this.assertRoot("delete");
    await this.client.deleteSession(this.sessionId);
  }

  /** @internal */
  applyAgentStatus(status: SessionStatus): SessionStatusSnapshot {
    const snapshot: SessionStatusSnapshot = {
      value: status,
      checkedAt: new Date().toISOString(),
    };
    this.state.agentStatus = snapshot;
    this.state.touch();
    this.invalidate();
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    this.emitter.emit({
      type: "status",
      status,
      checkedAt: snapshot.checkedAt,
    });
    return snapshot;
  }

  /** @internal */
  applyTitle(title: string): void {
    if (this.state.title === title) {
      return;
    }
    this.state.title = title;
    this.state.touch();
    this.invalidate();
    this.client.notifySessionSummaryChanged();
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    this.emitSynthetic({ sessionUpdate: "session_info_update", title });
  }

  /** @internal */
  notifySnapshotUpdated(): void {
    this.state.touch();
    this.invalidate();
    if (this.state.replaying) {
      this.state.replaySnapshotDirty = true;
    } else {
      this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    }
  }

  /** @internal */
  applyUpdate(update: SessionUpdate): void {
    if (this.state.lifecycle !== "active" && this.state.lifecycle !== "loading") {
      return;
    }

    if (
      this.state.loading &&
      (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update")
    ) {
      this.state.pendingStateUpdates.push(update);
      return;
    }

    const replay = this.state.replaying;

    try {
      if (update.sessionUpdate === "subagent_update") {
        this.client.applySubagentUpdate(this, update);
      } else if (update.sessionUpdate === "notice") {
        this.client.handleNotice(this, update);
        this.emitter.emit({ type: "notice", notice: update, replay });
      } else {
        const result = applyUpdateToState(this.state, update, !replay);
        if (result.kind === "state") {
          this.state.touch();
          this.invalidate();
          if (result.summaryChanged) {
            this.client.notifySessionSummaryChanged();
          }
          if (replay) {
            this.state.replaySnapshotDirty = true;
          } else {
            this.emitter.emit({ type: "snapshot", revision: this.state.revision });
          }
        } else if (result.kind === "timeline") {
          if (replay) {
            this.state.replayHadTimelineUpdates = true;
          } else {
            for (const event of result.events) {
              this.emitter.emit(event);
            }
          }
        }
      }

      this.emitter.emit({
        type: "update",
        update,
        replay,
        revision: this.state.revision,
        timelineRevision: this.state.timelineRevision,
      });
    } catch (error) {
      this.emitError(mapRequestError(update.sessionUpdate, error));
    }
  }

  /** @internal */
  beginReplay(): void {
    this.state.replaying = true;
    this.state.replaySnapshotDirty = false;
    this.state.replayHadTimelineUpdates = false;
  }

  /** @internal */
  finishLoading(response: LoadingResponse, options?: { emitEmptyReplayed?: boolean }): void {
    if (this.closedResolved) {
      return;
    }
    const deferredUpdates = this.state.finishLoading(response.configOptions ?? null, response.modes ?? null);
    this.state.touch();
    this.state.replaySnapshotDirty = true;

    for (const update of deferredUpdates) {
      try {
        const result = applyUpdateToState(this.state, update, false);
        if (result.kind === "state") {
          this.state.touch();
          this.state.replaySnapshotDirty = true;
        }
        this.emitter.emit({
          type: "update",
          update,
          replay: true,
          revision: this.state.revision,
          timelineRevision: this.state.timelineRevision,
        });
      } catch (error) {
        this.emitError(mapRequestError(update.sessionUpdate, error));
      }
    }

    this.state.lifecycle = "active";
    this.finishReplay({ emitEmptyReplayed: options?.emitEmptyReplayed ?? true });
  }

  /** @internal */
  finishReplay(options?: { emitEmptyReplayed?: boolean }): void {
    if (this.closedResolved) {
      return;
    }
    const emitEmptyReplayed = options?.emitEmptyReplayed ?? true;
    this.state.timeline.closeActiveSegment();
    this.state.replaying = false;

    for (const childId of this.state.subagents.keys()) {
      const child = this.client.getSession(childId);
      if (child && child.state.replaying) {
        child.finishReplay({ emitEmptyReplayed: false });
      }
    }

    const hadTimeline = this.state.replayHadTimelineUpdates;
    const snapshotDirty = this.state.replaySnapshotDirty;
    this.state.replayHadTimelineUpdates = false;
    this.state.replaySnapshotDirty = false;
    this.invalidate();

    if (emitEmptyReplayed || hadTimeline) {
      const timeline = this.getTimeline();
      this.emitter.emit({ type: "timeline-replayed", timeline });
    }
    if (snapshotDirty) {
      this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    }
  }

  /** @internal */
  markFailed(error: AcpError): void {
    if (this.closedResolved) {
      return;
    }
    this.state.loading = false;
    this.state.replaying = false;
    this.state.replaySnapshotDirty = false;
    this.state.replayHadTimelineUpdates = false;
    this.state.pendingStateUpdates.length = 0;
    this.state.lifecycle = "failed";
    this.state.touch();
    this.invalidate();
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    this.resolveClosed({ reason: "load-failed", error });
  }

  /** @internal */
  markClosed(info: SessionCloseInfo): void {
    this.state.loading = false;
    this.state.replaying = false;
    this.state.replaySnapshotDirty = false;
    this.state.replayHadTimelineUpdates = false;
    this.state.pendingStateUpdates.length = 0;

    if (this.closedResolved) {
      if (info.reason === "deleted" && this.state.lifecycle !== "deleted") {
        this.state.lifecycle = "deleted";
        this.state.touch();
        this.invalidate();
        this.emitter.emit({ type: "snapshot", revision: this.state.revision });
      }
      return;
    }
    this.state.lifecycle = info.reason === "deleted" ? "deleted" : "closed";
    this.state.isPrompting = false;
    this.state.touch();
    this.invalidate();
    this.emitter.emit({ type: "snapshot", revision: this.state.revision });
    this.resolveClosed(info);
  }

  /** @internal */
  invalidate(): void {
    this.snapshotCache = null;
  }

  private resolveClosed(info: SessionCloseInfo): void {
    if (this.closedResolved) {
      return;
    }
    this.closedResolved = true;
    this.closedDeferred.resolve(info);
    this.emitter.emit({ type: "closed", info });
  }

  private emitSynthetic(update: SessionUpdate): void {
    this.emitter.emit({
      type: "update",
      update,
      replay: false,
      revision: this.state.revision,
      timelineRevision: this.state.timelineRevision,
    });
  }

  private emitError(error: AcpError): void {
    this.client.reportError(error);
    this.emitter.emit({ type: "error", error });
  }

  private assertRoot(operation: string): void {
    if (this.kind === "subagent") {
      throw new AcpReadOnlySessionError(operation);
    }
  }

  private assertWritable(operation: string): void {
    this.assertRoot(operation);
    if (this.state.lifecycle !== "active") {
      throw new AcpSessionBusyError(`Session "${this.sessionId}" is ${this.state.lifecycle}, not active`);
    }
    if (!this.client.isReady()) {
      throw new AcpSessionBusyError("ACP client is not ready");
    }
  }
}
