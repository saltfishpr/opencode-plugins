import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { LocationEvents } from "../location-events.js";
import { logWarn } from "../log.js";
import {
  agentIDFromProvider,
  assertAcpSession,
  bindingForRequest,
  HEADER_REQUEST_KIND,
  HEADER_SESSION_ID,
  HEADER_VARIANT,
  isAcpProviderID,
  ownsAcpBinding,
  providerIDFor,
  updateBinding,
  type BindingRead,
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
  const events = new LocationEvents(ctx, "provider guard");
  let disposed = false;

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;

    const eventsClosed = events.dispose();
    const regs = registrations.splice(0, registrations.length);
    await Promise.allSettled([eventsClosed, ...regs.map((registration) => registration.dispose())]);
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

        const modelRef = toModelRef(input.model);
        await updateBinding(ctx, input.sessionID, (current, session) => {
          const binding = bindingForRequest(current);
          if (isAcp || binding?.kind === "acp") {
            assertAcpSession(session, binding, modelRef.providerID);
            if (binding !== undefined) return { ...binding, lastModel: modelRef };

            const agentID = agentIDFromProvider(modelRef.providerID);
            if (agentID === undefined) throw new Error("Invalid ACP provider ID.");
            return {
              kind: "acp",
              ownerSessionID: session.id,
              providerID: modelRef.providerID,
              agentID,
              lastModel: modelRef,
            };
          }
          return {
            ...binding,
            kind: "native",
            ownerSessionID: session.id,
            providerID: modelRef.providerID,
            lastModel: modelRef,
          };
        });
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

    events
      .on("session.model.selected", ({ data }) =>
        handleModelSelected(ctx, reverting, data.sessionID, data.model, data.previous),
      )
      .on("session.revert.committed", ({ data }) => handleRevertCommitted(ctx, data.sessionID))
      .start();
  } catch (error) {
    await dispose();
    throw error;
  }

  return { dispose };
}

async function handleModelSelected(
  ctx: Plugin.Context,
  reverting: Set<string>,
  sessionID: string,
  model: ModelRef,
  previous: ModelRef | undefined,
): Promise<void> {
  if (reverting.has(sessionID)) return;

  const selected = toModelRef(model);
  let directory: string | undefined;
  let result: BindingRead;
  try {
    result = await updateBinding(ctx, sessionID, (current, session) => {
      if (current.status !== "bound" || !sameModel(session.model, selected)) return undefined;
      const { binding } = current;
      if (!isSwitchAllowed(binding, selected.providerID)) {
        directory = session.location.directory;
        return undefined;
      }
      if (binding.kind === "native") {
        return { ...binding, ownerSessionID: session.id, providerID: selected.providerID, lastModel: selected };
      }
      if (
        !ownsAcpBinding(session, binding) ||
        session.revert !== undefined ||
        binding.invalidatedReason === "reverted"
      ) {
        return undefined;
      }
      return { ...binding, lastModel: selected };
    });
  } catch (error) {
    logWarn("acp", `could not check or update the binding for session ${sessionID}: ${messageOf(error)}`);
    return;
  }

  if (directory === undefined || result.status !== "bound") return;
  const { binding } = result;
  let previousModel = previous === undefined ? undefined : toModelRef(previous);
  if (
    result.source === "legacy" &&
    binding.kind === "acp" &&
    previousModel !== undefined &&
    previousModel.providerID === binding.agentID
  ) {
    const { variant } = previousModel;
    previousModel = {
      providerID: providerIDFor(binding.agentID),
      id: previousModel.id,
      ...(variant === undefined || variant === "" || variant === "default" ? {} : { variant }),
    };
  }

  try {
    const candidates = [previousModel, binding.lastModel].filter(
      (candidate): candidate is ModelRef => candidate !== undefined && isSwitchAllowed(binding, candidate.providerID),
    );
    const models = candidates.length === 0 ? [] : (await ctx.model.list({ location: { directory } })).data;
    const fallback = candidates.find((candidate) =>
      models.some(
        (entry) =>
          entry.providerID === candidate.providerID &&
          entry.id === candidate.id &&
          entry.enabled &&
          (candidate.variant === undefined || entry.variants.some((variant) => variant.id === candidate.variant)),
      ),
    );
    if (fallback === undefined) {
      logWarn("acp", `no available model to restore the binding for session ${sessionID}`);
      return;
    }

    const session = await ctx.session.get({ sessionID });
    if (!sameModel(session.model, selected) || reverting.has(sessionID)) return;
    reverting.add(sessionID);
    try {
      await ctx.session.switchModel({ sessionID, model: fallback });
    } finally {
      reverting.delete(sessionID);
    }
  } catch (error) {
    logWarn("acp", `could not revert disallowed model switch for session ${sessionID}: ${messageOf(error)}`);
  }
}

async function handleRevertCommitted(ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    await updateBinding(ctx, sessionID, (current, session) => {
      if (current.status !== "bound" || current.binding.kind !== "acp" || !ownsAcpBinding(session, current.binding)) {
        return undefined;
      }
      return { ...current.binding, invalidatedReason: "reverted" };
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

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.providerID === b.providerID && a.id === b.id && a.variant === b.variant;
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
