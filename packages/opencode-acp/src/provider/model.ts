import { isAbsolute, resolve } from "node:path";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
  SharedV3Warning,
} from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import { AcpCancelledError, AcpSessionBusyError, type AcpSession } from "../acp/index.js";
import { deferred, delay } from "../async.js";
import type { AgentConfig } from "../config.js";
import type { ElicitationBroker } from "../interaction/elicitation.js";
import type { PermissionBroker } from "../interaction/permission.js";
import type { AcpLocation } from "../location.js";
import { logWarn } from "../log.js";
import { selectConfigOption } from "../agent/catalog.js";
import type { AgentRegistry } from "../agent/registry.js";
import { restoreAcpSession } from "../agent/restore-session.js";
import { applySessionOptions } from "../agent/session-options.js";
import type { ReverseRequestDispatcher } from "../interaction/reverse-requests.js";
import {
  assertAcpSession,
  bindingForRequest,
  HEADER_REQUEST_KIND,
  HEADER_SESSION_ID,
  HEADER_VARIANT,
  readBinding,
  readHeader,
  updateBinding,
  type BindingRead,
  type BindingSession,
} from "./binding.js";
import { AcpStreamMapper, extractTailUserPrompt } from "./events.js";

const SETTLE_TIMEOUT_MS = 2_000;
const DEFAULT_SETTLING_PROMPTS = new Map<string, Promise<void>>();

const ZERO_USAGE: LanguageModelV3Usage = {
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

export interface AcpLanguageModelDeps {
  readonly ctx: Plugin.Context;
  readonly providerID: string;
  readonly agentID: string;
  readonly modelID: string;
  readonly agents: () => readonly AgentConfig[];
  readonly registry: AgentRegistry;
  readonly dispatcher: ReverseRequestDispatcher;
  readonly permission: PermissionBroker;
  readonly elicitation: ElicitationBroker;
  readonly trackSession: AcpLocation["trackSession"];
  readonly settlingPrompts?: Map<string, Promise<void>>;
}

/** LanguageModelV3 adapter that routes OpenCode turns to an ACP agent session. */
export class AcpLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly supportedUrls = {};
  readonly provider: string;
  readonly modelId: string;

  private readonly settlingPrompts: Map<string, Promise<void>>;

  constructor(private readonly deps: AcpLanguageModelDeps) {
    this.provider = deps.providerID;
    this.modelId = deps.modelID;
    this.settlingPrompts = deps.settlingPrompts ?? DEFAULT_SETTLING_PROMPTS;
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const sessionID = readHeader(options.headers, HEADER_SESSION_ID);
    const kind = readHeader(options.headers, HEADER_REQUEST_KIND);
    const rawVariant = readHeader(options.headers, HEADER_VARIANT);

    if (!sessionID) {
      throw new Error("Missing ACP session ID header on model request.");
    }
    if (kind !== undefined && kind !== "primary") {
      throw new Error(`ACP provider does not support "${kind}" requests.`);
    }

    const tracked = this.deps.trackSession(sessionID);
    const outerSignal =
      options.abortSignal === undefined ? tracked.signal : AbortSignal.any([tracked.signal, options.abortSignal]);
    const turnController = new AbortController();
    const { signal } = turnController;
    const onOuterAbort = () => turnController.abort();
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    if (outerSignal.aborted) onOuterAbort();

    let releaseLease: (() => void) | undefined;
    let unlisten: (() => void) | undefined;
    let unregister: (() => void) | undefined;
    let turnCleaned = false;
    const cleanupTurn = (): void => {
      if (turnCleaned) return;
      turnCleaned = true;
      outerSignal.removeEventListener("abort", onOuterAbort);
      unlisten?.();
      unlisten = undefined;
      unregister?.();
      unregister = undefined;
      tracked.release();
    };
    const checkCancelled = (): void => {
      if (signal.aborted) throw new AcpCancelledError();
    };
    const checkBinding = (current: BindingRead, session: BindingSession) => {
      checkCancelled();
      const binding = bindingForRequest(current);
      assertAcpSession(session, binding, this.provider);
      return binding;
    };
    const lastModel = {
      providerID: this.provider,
      id: this.modelId,
      ...(rawVariant ? { variant: rawVariant } : {}),
    };

    try {
      checkCancelled();
      const session = await this.deps.ctx.session.get({ sessionID }, { signal });
      const current = readBinding(session.metadata, session.id);
      let binding = checkBinding(current, session);
      let directory = session.location.directory;
      if (current.status === "bound" && current.source === "legacy") {
        const updated = await updateBinding(this.deps.ctx, sessionID, (latest, hostSession) => {
          const binding = checkBinding(latest, hostSession);
          directory = hostSession.location.directory;
          if (binding !== undefined && latest.status === "bound" && latest.source === "legacy") {
            return { ...binding, lastModel };
          }
          return undefined;
        });
        binding = bindingForRequest(updated);
      }
      checkCancelled();

      const existingSessionID = binding?.acpSessionID;
      const cwd = binding?.directory ?? directory;
      if (
        existingSessionID !== undefined &&
        (binding?.directory === undefined ||
          !isAbsolute(cwd) ||
          !isAbsolute(directory) ||
          resolve(cwd) !== resolve(directory))
      ) {
        throw new Error("The ACP session directory does not match the current directory. Please start a new session.");
      }

      const agent = this.deps.agents().find((item) => item.id === this.deps.agentID);
      if (agent === undefined) {
        throw new Error(`Unknown ACP agent "${this.deps.agentID}".`);
      }
      if (!agent.enabled) {
        throw new Error(`The ACP agent "${agent.name}" is disabled.`);
      }

      const connection = this.deps.registry.connection(agent.id);
      if (connection === undefined || !connection.available) {
        throw new Error(`The ACP agent "${agent.name}" is not available.`);
      }
      if (!connection.lease()) {
        throw new Error(`The ACP agent "${agent.name}" is restarting; please try again shortly.`);
      }
      releaseLease = () => connection.release();

      const client = await connection.ensureClient();
      checkCancelled();
      let acpSession: AcpSession;

      if (existingSessionID !== undefined) {
        const settling = this.settlingPrompts.get(existingSessionID);
        if (settling !== undefined) {
          await Promise.race([settling, delay(SETTLE_TIMEOUT_MS, signal)]);
          checkCancelled();
        }

        try {
          acpSession = await restoreAcpSession(client, { sessionId: existingSessionID, cwd }, signal);
        } catch (error) {
          if (error instanceof AcpCancelledError || error instanceof AcpSessionBusyError) throw error;
          throw new Error("This ACP session can no longer be resumed. Please start a new session.", { cause: error });
        }
      } else {
        acpSession = await client.newSession({ cwd });
      }

      checkCancelled();
      let modelApplied = false;
      let resolvedVariant: string | undefined =
        rawVariant !== undefined && rawVariant.length > 0 ? rawVariant : undefined;
      if (resolvedVariant === "default") {
        const catalog = connection.catalog(cwd);
        if (catalog !== undefined) {
          const hasDefaultThought =
            catalog.models
              .find((item) => item.id === this.modelId)
              ?.thoughts.some((thought) => thought.value === "default") ?? false;
          if (!hasDefaultThought) resolvedVariant = undefined;
        } else {
          await acpSession.setModel(this.modelId);
          checkCancelled();
          modelApplied = true;
          const thought = selectConfigOption(acpSession.getSnapshot().configOptions, "thought_level");
          if (!thought?.options.some((item) => item.value === "default")) {
            resolvedVariant = undefined;
          }
        }
      }

      await applySessionOptions(acpSession, agent, modelApplied ? undefined : this.modelId, resolvedVariant);
      checkCancelled();

      if (existingSessionID === undefined) {
        await updateBinding(this.deps.ctx, sessionID, (current, hostSession) => {
          const binding = checkBinding(current, hostSession);
          if (binding?.acpSessionID !== undefined && binding.acpSessionID !== acpSession.sessionId) {
            throw new Error("This conversation already has an ACP session. Please retry the request.");
          }
          return {
            ...binding,
            kind: "acp",
            ownerSessionID: hostSession.id,
            providerID: this.provider,
            agentID: agent.id,
            acpSessionID: acpSession.sessionId,
            directory: cwd,
            lastModel,
          };
        });
        checkCancelled();
      }

      const promptInput = extractTailUserPrompt(options.prompt);

      const mapper = new AcpStreamMapper({
        onTitle: (title) => {
          void this.deps.ctx.session.update({ sessionID, title }).catch((error: unknown) => {
            logWarn("acp", `could not sync title for session ${sessionID}: ${messageOf(error)}`);
          });
        },
      });

      checkCancelled();
      unregister = this.deps.dispatcher.register(acpSession.sessionId, {
        turn: {
          sessionID,
          agentID: agent.id,
          agentName: agent.name,
          cwd,
          signal,
        },
        permission: this.deps.permission,
        elicitation: this.deps.elicitation,
      });

      let streamClosed = false;
      const settlingPrompts = this.settlingPrompts;

      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start: (controller) => {
          const enqueue = (part: LanguageModelV3StreamPart): void => {
            if (streamClosed) return;
            try {
              controller.enqueue(part);
            } catch {
              streamClosed = true;
            }
          };

          const closeStream = (): void => {
            if (streamClosed) return;
            streamClosed = true;
            try {
              controller.close();
            } catch {
              // Stream may already be closed or cancelled.
            }
          };

          const errorStream = (error: unknown): void => {
            if (streamClosed) return;
            streamClosed = true;
            try {
              controller.error(error);
            } catch {
              // Stream may already be closed or cancelled.
            }
          };

          enqueue({ type: "stream-start", warnings: [] });

          unlisten = acpSession.subscribe((event) => {
            if (event.type === "update") {
              for (const part of mapper.handleUpdate(event.update)) {
                enqueue(part);
              }
              return;
            }
            if (event.type === "closed") {
              turnController.abort();
            }
          });

          const onTurnAbort = (): void => {
            cleanupTurn();
            closeStream();
          };
          signal.addEventListener("abort", onTurnAbort, { once: true });
          checkCancelled();
          const settled = deferred<void>();
          const promptPromise = acpSession.prompt(promptInput, { signal });
          settlingPrompts.set(acpSession.sessionId, settled.promise);

          void promptPromise
            .then(
              (response) => {
                if (streamClosed) return;
                for (const part of mapper.finish(response)) {
                  enqueue(part);
                }
                closeStream();
              },
              (error: unknown) => {
                if (signal.aborted || error instanceof AcpCancelledError) {
                  closeStream();
                  return;
                }
                errorStream(error);
              },
            )
            .finally(() => {
              signal.removeEventListener("abort", onTurnAbort);
              cleanupTurn();
              if (settlingPrompts.get(acpSession.sessionId) === settled.promise) {
                settlingPrompts.delete(acpSession.sessionId);
              }
              settled.resolve();
              releaseLease?.();
            })
            .catch(errorStream);
        },
        cancel: () => {
          streamClosed = true;
          turnController.abort();
        },
      });

      return { stream };
    } catch (error) {
      cleanupTurn();
      releaseLease?.();
      if (signal.aborted) throw new AcpCancelledError();
      throw error;
    }
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options);
    const reader = stream.getReader();

    const content: LanguageModelV3Content[] = [];
    const textBuffers = new Map<string, string>();
    const reasoningBuffers = new Map<string, string>();
    let warnings: SharedV3Warning[] = [];
    let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: undefined };
    let usage: LanguageModelV3Usage = ZERO_USAGE;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        switch (value.type) {
          case "stream-start":
            warnings = value.warnings;
            break;
          case "text-start":
            textBuffers.set(value.id, "");
            break;
          case "text-delta":
            textBuffers.set(value.id, (textBuffers.get(value.id) ?? "") + value.delta);
            break;
          case "text-end": {
            const text = textBuffers.get(value.id) ?? "";
            textBuffers.delete(value.id);
            content.push({ type: "text", text });
            break;
          }
          case "reasoning-start":
            reasoningBuffers.set(value.id, "");
            break;
          case "reasoning-delta":
            reasoningBuffers.set(value.id, (reasoningBuffers.get(value.id) ?? "") + value.delta);
            break;
          case "reasoning-end": {
            const text = reasoningBuffers.get(value.id) ?? "";
            reasoningBuffers.delete(value.id);
            content.push({ type: "reasoning", text });
            break;
          }
          case "tool-call":
          case "tool-result":
          case "tool-approval-request":
          case "file":
          case "source":
            content.push(value);
            break;
          case "finish":
            finishReason = value.finishReason;
            usage = value.usage;
            break;
          case "error":
            throw value.error instanceof Error ? value.error : new Error(String(value.error));
          default:
            break;
        }
      }
    } finally {
      reader.releaseLock();
    }

    return { content, finishReason, usage, warnings };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
