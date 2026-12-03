import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionOutcome,
  RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import type { Plugin } from "@opencode/plugin";
import type { AcpSession } from "../acp/index.js";
import { launchFingerprint } from "../config.js";
import type { TurnContext } from "../interaction/permission.js";
import { buildResourceBlocks, lastUserPrompt, PromptFiles } from "../projector/media.js";
import { EMPTY_USAGE } from "../projector/model.js";
import { OTHER, streamSessionTurn, toStream } from "../projector/stream.js";
import { selectConfigOption, type AgentConnection } from "./connection.js";
import { earlierUserText, hasAssistantHistory, promptUserCount } from "./prompt-history.js";
import type { AcpServer } from "./server.js";
import { readBinding, readProviderPin, updateBinding, writeProviderPin } from "./session-binding.js";
import { applySessionMode, type AcpSessionRuntime } from "./session-runtime.js";

export interface TurnHooks {
  readonly requestPermission: (
    params: RequestPermissionRequest,
    turn: TurnContext,
  ) => Promise<RequestPermissionOutcome>;
  readonly requestElicitation: (
    params: CreateElicitationRequest,
    turn: TurnContext,
  ) => Promise<CreateElicitationResponse>;
}

export interface ProviderDeps {
  readonly server: AcpServer;
  readonly directory: string;
  readonly connection: (agentID: string) => AgentConnection | undefined;
  readonly runtime: (sessionID: string, agentID: string) => AcpSessionRuntime | undefined;
}

export function createLanguageModel(bridge: Bridge): LanguageModelV3 {
  const { agentID, modelID } = bridge;
  return {
    specificationVersion: "v3",
    provider: agentID,
    modelId: modelID,
    supportedUrls: {},
    async doGenerate(options: LanguageModelV3CallOptions) {
      const stream = toStream(turn(bridge, options));
      const reader = stream.getReader();
      const texts: string[] = [];
      const reasoning: string[] = [];
      let finishReason: LanguageModelV3FinishReason = { unified: "other", raw: "other" };
      let usage: LanguageModelV3Usage = EMPTY_USAGE;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.type === "text-delta") texts.push(value.delta);
        else if (value.type === "reasoning-delta") reasoning.push(value.delta);
        else if (value.type === "finish") {
          finishReason = value.finishReason;
          usage = value.usage;
        } else if (value.type === "error") throw value.error;
      }

      const content: Array<{ type: "text"; text: string } | { type: "reasoning"; text: string }> = [];
      if (reasoning.length > 0) content.push({ type: "reasoning", text: reasoning.join("") });
      if (texts.length > 0) content.push({ type: "text", text: texts.join("") });
      return { content, finishReason, usage, warnings: [] };
    },
    async doStream(options: LanguageModelV3CallOptions) {
      return { stream: toStream(turn(bridge, options)) };
    },
  };
}

export interface Bridge {
  readonly ctx: Plugin.Context;
  readonly deps: ProviderDeps;
  readonly agentID: string;
  readonly modelID: string;
  readonly hooks: TurnHooks;
  readonly promptFiles: PromptFiles;
}

async function* turn(bridge: Bridge, options: LanguageModelV3CallOptions): AsyncGenerator<LanguageModelV3StreamPart> {
  const { ctx, deps, agentID, modelID, hooks, promptFiles } = bridge;
  const { directory } = deps;
  const headers = options.headers ?? {};
  const sessionID = String(headers["x-opencode-session-id"] ?? "");
  const kind = String(headers["x-opencode-request-kind"] ?? "");
  const variant = String(headers["x-opencode-variant"] ?? "") || undefined;

  if (sessionID.length === 0) {
    yield* errorTurn("ACP request is missing its OpenCode session. Update the plugin or start a new conversation.");
    return;
  }
  if (kind !== "primary") {
    yield* errorTurn("ACP models do not serve auxiliary requests. This request was blocked.");
    return;
  }

  const connection = deps.connection(agentID);
  if (connection === undefined || connection.isClosed) {
    yield* errorTurn("The ACP agent is no longer available.");
    return;
  }
  const agent = connection.agent;
  const runtime = deps.runtime(sessionID, agentID);
  if (runtime === undefined) {
    yield* errorTurn("The ACP agent is no longer available.");
    return;
  }

  const pin = await readProviderPin(ctx, sessionID);
  if (pin !== undefined && pin !== agentID) {
    yield* errorTurn("This conversation is pinned to another provider. Start a new conversation.");
    return;
  }

  let binding = await readBinding(ctx, sessionID);
  if (binding === undefined && hasAssistantHistory(options.prompt)) {
    yield* errorTurn("This conversation already used another provider. Start a new conversation.");
    return;
  }

  if (binding !== undefined) {
    const restored = await runtime.ensureSession();
    if (restored.status === "readonly") {
      yield* errorTurn(readonlyText(restored.reason));
      return;
    }
    if (restored.status === "ready") binding = restored.binding;
  }

  const release = await runtime.lock();
  if (release === undefined) {
    yield* errorTurn("The ACP agent is busy with a settings change. Try again in a moment.");
    return;
  }

  let session: AcpSession | undefined;
  let unregister: (() => void) | undefined;
  let promptResult: Promise<void> | undefined;
  let promptFailed = false;

  try {
    // A concurrent turn on the same OpenCode session may have created or
    // changed the binding while this one waited for the lock.
    const lockedBinding = await readBinding(ctx, sessionID);
    if (lockedBinding !== undefined) binding = lockedBinding;

    if (binding === undefined) {
      session = await runtime.createSession();
      const mode = agent.defaultMode;
      if (mode.length > 0) await applySessionMode(session, mode).catch(() => {});
      binding = await updateBinding(ctx, sessionID, {
        agent: agentID,
        session: session.sessionId,
        cwd: directory,
        owner: sessionID,
        launch: launchFingerprint(agent),
        turn: "running",
      });
      await writeProviderPin(ctx, sessionID, agentID);
    } else {
      const live = runtime.live(binding);
      if (live !== undefined) session = live;
    }

    if (session === undefined || binding === undefined) {
      const restored = await runtime.ensureSession();
      if (restored.status !== "ready") {
        yield* errorTurn(readonlyText(restored.status === "readonly" ? restored.reason : "loadFailed"));
        return;
      }
      session = restored.session;
      binding = restored.binding;
    }

    const prompt = lastUserPrompt(options.prompt);
    const previousCount = binding?.dispatchedUserCount ?? 0;
    const dispatchCount = promptUserCount(options.prompt);
    if (binding !== undefined && dispatchCount <= previousCount) {
      yield* errorTurn("This input was already sent. Wait for the agent or start a new conversation.");
      return;
    }
    const earlier = earlierUserText(options.prompt, previousCount);
    const files = promptFiles.get(sessionID, prompt.text);
    const resources =
      files === undefined
        ? { blocks: [], warnings: [] }
        : await buildResourceBlocks(files, {
            cwd: directory,
            embedded: connection.capabilities?.embeddedContext === true,
          });
    const blocks = [
      ...(earlier === undefined ? [] : [{ type: "text" as const, text: earlier }]),
      ...prompt.blocks,
      ...resources.blocks,
    ];

    if (blocks.length === 0) {
      yield* errorTurn("This message has no content the ACP agent can receive.");
      return;
    }

    for (const warning of [...prompt.warnings, ...resources.warnings]) {
      yield* say(warning);
    }

    await updateBinding(ctx, sessionID, { turn: "running", dispatchedUserCount: dispatchCount });

    const modelOptions = session.getSnapshot().configOptions;
    if (selectConfigOption(modelOptions, "model") === undefined) {
      yield* errorTurn("This ACP session does not expose a model option.");
      return;
    }
    await session.setModel(modelID);
    if (variant !== undefined) {
      const thought = selectConfigOption(session.getSnapshot().configOptions, "thought_level");
      if (thought !== undefined && thought.options.some((option) => option.value === variant)) {
        await session.setConfigOption(thought.id, variant);
      }
    }

    const mode = binding.pendingMode ?? binding.mode ?? agent.defaultMode;
    if (mode.length > 0) {
      const applied = await applySessionMode(session, mode).catch(() => "unavailable" as const);
      if (applied === "applied") {
        binding = await updateBinding(ctx, sessionID, { mode, pendingMode: undefined });
      }
    }

    const turnContext: TurnContext = {
      sessionID,
      agentName: agent.name,
      cwd: directory,
      signal: options.abortSignal ?? new AbortController().signal,
    };
    unregister = runtime.registerTurn(session.sessionId, {
      turn: turnContext,
      requestPermission: hooks.requestPermission,
      requestElicitation: hooks.requestElicitation,
    });

    const stream = streamSessionTurn({
      session,
      blocks,
      sessionID,
      cwd: directory,
      signal: options.abortSignal,
      onTitle: (title) => {
        void ctx.session.update({ sessionID, title }).catch(() => {});
      },
      onPrompt: (settled) => {
        promptResult = settled;
      },
    });

    for await (const part of stream) yield part;

    if (promptResult !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        promptResult.then(
          () => "ok" as const,
          () => "failed" as const,
        ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 2_000);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (settled !== "ok") promptFailed = true;
      if (settled === "timeout") void session.cancel().catch(() => {});
    }

    const cancelled = options.abortSignal?.aborted === true;
    await updateBinding(ctx, sessionID, {
      turn: cancelled ? "cancelled" : promptFailed ? "failed" : "completed",
    });
  } catch (error) {
    await updateBinding(ctx, sessionID, { turn: "failed" }).catch(() => {});
    yield* errorTurn(errorText(error));
  } finally {
    unregister?.();
    release();
  }
}

function errorTurn(text: string): AsyncGenerator<LanguageModelV3StreamPart> {
  return say(text);
}

async function* say(text: string): AsyncGenerator<LanguageModelV3StreamPart> {
  const id = crypto.randomUUID();
  yield { type: "text-start", id };
  yield { type: "text-delta", id, delta: text };
  yield { type: "text-end", id };
  yield { type: "finish", finishReason: OTHER, usage: EMPTY_USAGE };
}

function readonlyText(reason: string): string {
  switch (reason) {
    case "unsupported":
      return "This ACP agent cannot resume or load the conversation. Start a new conversation to continue.";
    case "notFound":
      return "The agent no longer has this conversation. Start a new conversation to continue.";
    case "directory":
      return "The conversation's directory changed. Start a new conversation in the current directory.";
    case "identity":
      return "The agent's launch configuration changed. Start a new conversation to continue.";
    case "timeout":
      return "The ACP agent did not finish restoring this conversation. Start a new conversation or try again.";
    case "unavailable":
      return "The ACP agent is not available on this server.";
    default:
      return "This conversation cannot be restored. Start a new conversation to continue.";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? `ACP request failed: ${error.message}` : `ACP request failed: ${String(error)}`;
}
