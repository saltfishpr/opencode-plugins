import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { logWarn } from "../log.js";
import {
  agentIDFromProvider,
  HEADER_REQUEST_KIND,
  HEADER_SESSION_ID,
  HEADER_VARIANT,
  isAcpProviderID,
  readBinding,
  updateBinding,
  type ModelRef,
  type SessionBinding,
} from "./binding.js";

const TITLE_MAX_LENGTH = 60;
const FALLBACK_TITLE = "ACP chat";

/**
 * Registers session hooks and event listeners that enforce immutable
 * session-to-provider bindings, inject ACP request headers, and intercept host
 * auxiliary requests for ACP providers.
 *
 * Any registration failure unwinds already-registered hooks before rejecting.
 * Disposing the returned handle is idempotent.
 */
export async function registerProviderGuard(ctx: Plugin.Context): Promise<Registration> {
  const registrations: Registration[] = [];
  const reverting = new Set<string>();
  let eventsAbort: AbortController | undefined;
  let eventLoop: Promise<void> | undefined;
  let disposed = false;

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;

    eventsAbort?.abort();
    eventsAbort = undefined;

    const loop = eventLoop;
    eventLoop = undefined;

    const regs = registrations.splice(0, registrations.length);
    await Promise.allSettled([
      ...(loop === undefined ? [] : [loop]),
      ...regs.map((registration) => registration.dispose()),
    ]);
    reverting.clear();
  };

  try {
    registrations.push(
      await ctx.session.hook("model.request", async (input) => {
        const isAcp = isAcpProviderID(input.model.providerID);
        if (isAcp) {
          input.headers[HEADER_SESSION_ID] = input.sessionID;
          input.headers[HEADER_REQUEST_KIND] = input.kind;
          input.headers[HEADER_VARIANT] = input.model.variant ?? "";
        }

        if (input.kind !== "primary") return;

        const session = await ctx.session.get({ sessionID: input.sessionID });
        const binding = readBinding(session.metadata);
        const modelRef = toModelRef(input.model);

        if (binding?.kind === "native") {
          if (isAcp) {
            throw new Error("Native sessions cannot switch to an ACP provider. Please start a new session.");
          }
          if (binding.ownerSessionID !== input.sessionID || !sameModel(binding.lastModel, modelRef)) {
            await updateBinding(ctx, input.sessionID, (current) => {
              if (current === undefined || current.kind !== "native") return current;
              return {
                ...current,
                ownerSessionID: input.sessionID,
                providerID: modelRef.providerID,
                lastModel: modelRef,
              };
            });
          }
          return;
        }

        const isBoundAcp = binding?.kind === "acp";

        if (isAcp || isBoundAcp) {
          if (session.fork !== undefined || (binding !== undefined && binding.ownerSessionID !== input.sessionID)) {
            throw new Error("Forked ACP sessions are not supported yet. Please start a new session.");
          }
          if (session.revert !== undefined || binding?.invalidatedReason === "reverted") {
            throw new Error("ACP sessions do not support reverting history. Please start a new session.");
          }
        }

        if (binding === undefined) {
          const agentID = isAcp ? agentIDFromProvider(input.model.providerID) : undefined;
          await updateBinding(ctx, input.sessionID, (current) => {
            if (current !== undefined) return current;
            return {
              kind: isAcp ? "acp" : "native",
              ownerSessionID: input.sessionID,
              providerID: input.model.providerID,
              ...(agentID === undefined ? {} : { agentID }),
              lastModel: modelRef,
            };
          });
          return;
        }

        if (input.model.providerID !== binding.providerID) {
          throw new Error("This session is bound to an ACP provider and cannot switch to another provider.");
        }
        if (!sameModel(binding.lastModel, modelRef)) {
          await updateBinding(ctx, input.sessionID, (current) => {
            if (current === undefined || current.ownerSessionID !== input.sessionID) return current;
            return { ...current, lastModel: modelRef };
          });
        }
      }),
    );

    registrations.push(
      await ctx.session.hook("context", (input) => {
        if (isAcpProviderID(input.model.providerID)) {
          input.system = [];
        }
      }),
    );

    registrations.push(
      await ctx.session.hook("title", (input) => {
        if (isAcpProviderID(input.model.providerID)) {
          input.result = deriveTitle(input.messages);
        }
      }),
    );

    registrations.push(
      await ctx.session.hook("compaction", (input) => {
        if (isAcpProviderID(input.model.providerID)) {
          input.result = { summary: "Context compaction is managed by the ACP agent." };
        }
      }),
    );

    registrations.push(
      await ctx.session.hook("generate", (input) => {
        if (isAcpProviderID(input.model.providerID)) {
          throw new Error("Auxiliary generate requests are not supported on ACP providers.");
        }
      }),
    );

    const abort = new AbortController();
    eventsAbort = abort;
    eventLoop = watchEvents(ctx, reverting, abort.signal);
  } catch (error) {
    await dispose();
    throw error;
  }

  return { dispose };
}

async function watchEvents(ctx: Plugin.Context, reverting: Set<string>, signal: AbortSignal): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: ["session.model.selected", "session.revert.committed"],
      signal,
    })) {
      if (signal.aborted) return;

      if (event.type === "session.model.selected") {
        await handleModelSelected(ctx, reverting, event.data.sessionID, event.data.model, event.data.previous);
      } else if (event.type === "session.revert.committed") {
        await handleRevertCommitted(ctx, event.data.sessionID);
      }
    }
  } catch (error) {
    if (!signal.aborted) {
      logWarn("acp", `provider guard event subscription stopped: ${messageOf(error)}`);
    }
  }
}

async function handleModelSelected(
  ctx: Plugin.Context,
  reverting: Set<string>,
  sessionID: string,
  model: ModelRef,
  previous: ModelRef | undefined,
): Promise<void> {
  if (reverting.has(sessionID)) return;

  let binding: SessionBinding | undefined;
  try {
    const session = await ctx.session.get({ sessionID });
    binding = readBinding(session.metadata);
  } catch (error) {
    logWarn("acp", `could not inspect session ${sessionID} on model switch: ${messageOf(error)}`);
    return;
  }

  if (binding === undefined) return;

  const selected = toModelRef(model);
  if (isSwitchAllowed(binding, selected.providerID)) {
    if (binding.kind === "native") {
      if (binding.ownerSessionID !== sessionID || !sameModel(binding.lastModel, selected)) {
        try {
          await updateBinding(ctx, sessionID, (current) => {
            if (current === undefined || current.kind !== "native") return current;
            return {
              ...current,
              ownerSessionID: sessionID,
              providerID: selected.providerID,
              lastModel: selected,
            };
          });
        } catch (error) {
          logWarn("acp", `could not update lastModel for session ${sessionID}: ${messageOf(error)}`);
        }
      }
    } else if (binding.ownerSessionID === sessionID && !sameModel(binding.lastModel, selected)) {
      try {
        await updateBinding(ctx, sessionID, (current) => {
          if (current === undefined || current.ownerSessionID !== sessionID) return current;
          return { ...current, lastModel: selected };
        });
      } catch (error) {
        logWarn("acp", `could not update lastModel for session ${sessionID}: ${messageOf(error)}`);
      }
    }
    return;
  }

  const fallback =
    previous !== undefined && isSwitchAllowed(binding, previous.providerID) ? toModelRef(previous) : binding.lastModel;
  if (fallback === undefined) return;

  reverting.add(sessionID);
  try {
    await ctx.session.switchModel({ sessionID, model: fallback });
  } catch (error) {
    logWarn("acp", `could not revert disallowed model switch for session ${sessionID}: ${messageOf(error)}`);
  } finally {
    reverting.delete(sessionID);
  }
}

async function handleRevertCommitted(ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    await updateBinding(ctx, sessionID, (current) => {
      if (current === undefined || current.kind !== "acp") return current;
      if (current.ownerSessionID !== sessionID) return current;
      if (current.invalidatedReason === "reverted") return current;
      return { ...current, invalidatedReason: "reverted" };
    });
  } catch (error) {
    logWarn("acp", `could not mark reverted ACP session ${sessionID}: ${messageOf(error)}`);
  }
}

function isSwitchAllowed(binding: SessionBinding, nextProviderID: string): boolean {
  if (binding.kind === "acp") {
    return nextProviderID === binding.providerID;
  }
  return !isAcpProviderID(nextProviderID);
}

function toModelRef(model: ModelRef): ModelRef {
  return {
    providerID: model.providerID,
    id: model.id,
    ...(model.variant === undefined ? {} : { variant: model.variant }),
  };
}

function normalizeVariant(variant: string | undefined): string | undefined {
  if (variant === undefined || variant === "" || variant === "default") return undefined;
  return variant;
}

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.providerID === b.providerID && a.id === b.id && normalizeVariant(a.variant) === normalizeVariant(b.variant);
}

function deriveTitle(messages: readonly SessionRequestMessage[]): string {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = message.content
      .filter(
        (part): part is Extract<(typeof message.content)[number], { readonly type: "text" }> => part.type === "text",
      )
      .map((part) => part.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length === 0) continue;
    return text.length <= TITLE_MAX_LENGTH ? text : text.slice(0, TITLE_MAX_LENGTH).trimEnd();
  }
  return FALLBACK_TITLE;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
