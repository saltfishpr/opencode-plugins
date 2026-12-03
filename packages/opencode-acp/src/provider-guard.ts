import type { ModelRef, SessionGetOutput, SessionMessageInfo } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { logDebug, logInfo, logWarn } from "./log.js";
import {
  isReadOnlyProvider,
  NATIVE_PROVIDER,
  providerOf,
  recordedProvider as recordedProviderFor,
} from "./provider-policy.js";
import { readAcpMetadata, readAcpProvider } from "./session-metadata.js";
import { writeAcpProvider } from "./sessions.js";

export interface ProviderGuardOptions {
  /** Whether this provider ID belongs to an enabled ACP provider. */
  readonly isAcpProvider: (providerID: string) => boolean;
  /** A model to fall back to when an ACP conversation has no recorded model. */
  readonly defaultModel: (providerID: string) => ModelRef | undefined;
}

export interface ProviderGuard {
  created(input: { sessionID: string; model?: ModelRef; metadata?: unknown }): void;
  prompt(sessionID: string): Promise<void>;
  selected(input: { sessionID: string; model: ModelRef; previous?: ModelRef }): void;
  clear(sessionID: string): void;
}

/** A conversation whose ACP provider no longer exists accepts no new prompts. */
class ReadOnlyConversationError extends Error {
  constructor() {
    super("该 ACP provider 已停用或移除，当前对话只读，请新建对话。");
    this.name = "ReadOnlyConversationError";
  }
}

/** A native OpenCode subagent session cannot run on an ACP provider. */
class SubagentAcpProviderError extends Error {
  constructor() {
    super("OpenCode 原生 subagent 不允许使用 ACP provider，请在主会话中使用 `acp_delegate` 工具委托后台 ACP 任务。");
    this.name = "SubagentAcpProviderError";
  }
}

/**
 * Keeps a started conversation on its first provider. The provider is stored in
 * `metadata.acpProvider`: `"native"` for non-ACP providers, or the ACP provider
 * ID. A recorded ACP provider that is no longer enabled puts the conversation in
 * a read-only state instead of letting it move to another provider.
 */
export function createProviderGuard(ctx: Plugin.Context, options: ProviderGuardOptions): ProviderGuard {
  // Session IDs that already have a conversation, bounded so abandoned sessions do not leak.
  const started = new Map<string, true>();
  const lastAllowed = new Map<string, ModelRef>();
  const queues = new Map<string, Promise<void>>();

  const scopeOf = (providerID: string): string => providerOf(providerID, options.isAcpProvider);

  const remember = <T>(map: Map<string, T>, key: string, value: T): void => {
    map.delete(key);
    map.set(key, value);
    while (map.size > 2_000) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const enqueue = (sessionID: string, task: () => Promise<void>, propagate = false): Promise<void> => {
    const previous = queues.get(sessionID) ?? Promise.resolve();
    const next = previous.then(task, task).catch((error: unknown) => {
      if (propagate && (error instanceof ReadOnlyConversationError || error instanceof SubagentAcpProviderError)) {
        logInfo("acp", `session ${sessionID} blocked: ${error.message}`);
        throw error;
      }
      logWarn("acp", `could not enforce the provider of ${sessionID}: ${message(error)}`);
    });
    const tail = next.catch(() => {});
    queues.set(sessionID, tail);
    void tail.finally(() => {
      if (queues.get(sessionID) === tail) queues.delete(sessionID);
    });
    return next;
  };

  const isStarted = async (sessionID: string, info: SessionGetOutput): Promise<boolean> => {
    if (started.has(sessionID)) return true;
    if (readAcpMetadata(info.metadata) !== undefined) {
      remember(started, sessionID, true);
      return true;
    }

    try {
      const messages = await ctx.session.context({ sessionID });
      if (!messages.some(hasConversation)) return false;
    } catch (error) {
      logDebug("acp", `could not read the messages of ${sessionID}: ${message(error)}`);
      return false;
    }

    remember(started, sessionID, true);
    return true;
  };

  const recordedProvider = async (sessionID: string, info: SessionGetOutput): Promise<string | undefined> => {
    const stored = recordedProviderFor(info.metadata, undefined, options.isAcpProvider);
    if (stored !== undefined) return stored;

    const fallback = lastAllowed.get(sessionID) ?? (await lastAssistantModel(ctx, sessionID, () => true));
    return recordedProviderFor(info.metadata, fallback, options.isAcpProvider);
  };

  const restore = async (sessionID: string, recorded: string, candidates: readonly (ModelRef | undefined)[]) => {
    const allowed = (model: ModelRef | undefined): ModelRef | undefined =>
      model !== undefined && scopeOf(model.providerID) === recorded ? model : undefined;

    let target = candidates.map(allowed).find((model) => model !== undefined);
    if (target === undefined) target = allowed(lastAllowed.get(sessionID));
    if (target === undefined) {
      target = await lastAssistantModel(ctx, sessionID, (model) => scopeOf(model.providerID) === recorded);
    }
    if (target === undefined && recorded !== NATIVE_PROVIDER) target = options.defaultModel(recorded);

    if (target === undefined) {
      logWarn("acp", `no model to restore the provider ${recorded} of ${sessionID}`);
      return;
    }

    await ctx.session.switchModel({ sessionID, model: target });
    remember(lastAllowed, sessionID, target);
    logInfo("acp", `blocked a provider switch in ${sessionID}; restored ${target.providerID}/${target.id}`);
  };

  return {
    created(input: { sessionID: string; model?: ModelRef; metadata?: unknown }): void {
      const { model, sessionID } = input;
      if (model === undefined || readAcpProvider(input.metadata) !== undefined) return;

      void enqueue(sessionID, async () => {
        const info = await ctx.session.get({ sessionID });
        // Child sessions do not participate in whole-session provider pinning.
        if (info.parentID !== undefined) return;
        if (readAcpProvider(info.metadata) !== undefined) return;
        await writeAcpProvider(
          ctx,
          sessionID,
          recordedProviderFor(info.metadata, model, options.isAcpProvider) ?? scopeOf(model.providerID),
        );
      });
    },

    prompt(sessionID: string): Promise<void> {
      return enqueue(
        sessionID,
        async () => {
          const info = await ctx.session.get({ sessionID });
          const model = info.model;
          if (model === undefined) return;

          if (info.parentID !== undefined) {
            if (options.isAcpProvider(model.providerID)) throw new SubagentAcpProviderError();
            return;
          }

          const recorded = await recordedProvider(sessionID, info);
          if (isReadOnlyProvider(recorded, options.isAcpProvider)) throw new ReadOnlyConversationError();

          if (!(await isStarted(sessionID, info))) {
            await writeAcpProvider(ctx, sessionID, scopeOf(model.providerID));
            remember(started, sessionID, true);
            remember(lastAllowed, sessionID, model);
            return;
          }

          const provider = recorded ?? scopeOf(model.providerID);
          await writeAcpProvider(ctx, sessionID, provider);
          if (scopeOf(model.providerID) === provider) {
            remember(lastAllowed, sessionID, model);
            return;
          }

          await restore(sessionID, provider, [model]);
        },
        true,
      );
    },

    selected(input: { sessionID: string; model: ModelRef; previous?: ModelRef }): void {
      const { model, previous, sessionID } = input;
      void enqueue(sessionID, async () => {
        const info = await ctx.session.get({ sessionID });
        if (info.parentID !== undefined) return;
        const recorded = await recordedProvider(sessionID, info);

        if (isReadOnlyProvider(recorded, options.isAcpProvider)) return;

        if (!(await isStarted(sessionID, info))) {
          const next = scopeOf(model.providerID);
          if (readAcpProvider(info.metadata) !== next) await writeAcpProvider(ctx, sessionID, next);
          return;
        }

        const base = previous ?? info.model;
        let provider = recorded;
        if (provider === undefined) {
          const fallback = base ?? (await lastAssistantModel(ctx, sessionID, () => true));
          provider = fallback === undefined ? undefined : scopeOf(fallback.providerID);
        }
        if (provider === undefined) return;
        await writeAcpProvider(ctx, sessionID, provider);

        if (scopeOf(model.providerID) === provider) {
          remember(lastAllowed, sessionID, model);
          return;
        }

        await restore(sessionID, provider, [previous, info.model, model]);
      });
    },

    clear(sessionID: string): void {
      started.delete(sessionID);
      lastAllowed.delete(sessionID);
      queues.delete(sessionID);
    },
  };
}

function hasConversation(message: SessionMessageInfo): boolean {
  return message.type === "user" || message.type === "assistant";
}

/** The newest assistant model matching `matches`, or `undefined` when the messages are unreadable. */
async function lastAssistantModel(
  ctx: Plugin.Context,
  sessionID: string,
  matches: (model: ModelRef) => boolean,
): Promise<ModelRef | undefined> {
  try {
    const messages = await ctx.session.context({ sessionID });
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.type !== "assistant" || !matches(message.model)) continue;
      return message.model;
    }
  } catch (error) {
    logDebug("acp", `could not read the messages of ${sessionID}: ${message(error)}`);
  }
  return undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
