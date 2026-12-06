import type { ClientSnapshot, SessionSnapshot, SubagentSnapshot } from "../types/public.js";
import { deriveMode, deriveModel, deriveThoughtLevel } from "./config.js";
import type { SessionState, SubagentMeta } from "./state.js";

function subagentSnapshot(meta: SubagentMeta, parent: SessionState): SubagentSnapshot {
  return {
    sessionId: meta.sessionId,
    title: meta.title,
    description: meta.description,
    cwd: meta.reportedCwd ?? parent.effectiveCwd(),
    additionalDirectories: meta.reportedAdditionalDirectories
      ? [...meta.reportedAdditionalDirectories]
      : parent.effectiveAdditionalDirectories(),
    capabilities: meta.capabilities,
    state: meta.state,
  };
}

function subagentCapabilities(state: SessionState) {
  if (!state.parent) {
    return null;
  }
  return state.parent.subagents.get(state.sessionId)?.capabilities ?? null;
}

export function buildSessionSnapshot(state: SessionState, clientReady: boolean, canCloseCap: boolean): SessionSnapshot {
  const subagents: SubagentSnapshot[] = [...state.subagents.values()].map((meta) => subagentSnapshot(meta, state));

  const active = clientReady && state.lifecycle === "active";
  const canConfigure =
    active && state.kind === "root" && (state.hasConfigOptions ? state.configOptions.length > 0 : state.modes !== null);
  const canCancel = active && (state.kind === "root" ? state.isPrompting : subagentCapabilities(state)?.cancel != null);

  return Object.freeze({
    sessionId: state.sessionId,
    parentSessionId: state.parent?.sessionId ?? null,
    kind: state.kind,
    lifecycle: state.lifecycle,
    cwd: state.effectiveCwd(),
    additionalDirectories: state.effectiveAdditionalDirectories(),
    title: state.title,
    updatedAt: state.updatedAt,
    hasConfigOptions: state.hasConfigOptions,
    configOptions: [...state.configOptions],
    modes: state.modes
      ? {
          currentModeId: state.modes.currentModeId,
          availableModes: [...state.modes.availableModes],
        }
      : null,
    mode: deriveMode(state.hasConfigOptions, state.configOptions, state.modes),
    model: deriveModel(state.hasConfigOptions, state.configOptions),
    thoughtLevel: deriveThoughtLevel(state.hasConfigOptions, state.configOptions),
    availableCommands: [...state.availableCommands],
    usage: state.usage
      ? {
          used: state.usage.used,
          size: state.usage.size,
          cost: state.usage.cost ? { amount: state.usage.cost.amount, currency: state.usage.cost.currency } : null,
          ...(state.usage._meta !== undefined ? { _meta: state.usage._meta } : {}),
        }
      : null,
    subagents,
    isPrompting: state.isPrompting,
    agentStatus: state.agentStatus ? { ...state.agentStatus } : null,
    revision: state.revision,
    canPrompt: active && state.kind === "root" && !state.isPrompting,
    canCancel,
    canConfigure,
    canClose: active && canCloseCap && state.kind === "root",
  });
}

export function buildClientSnapshot(input: {
  state: ClientSnapshot["state"];
  agentInfo: ClientSnapshot["agentInfo"];
  agentCapabilities: ClientSnapshot["agentCapabilities"];
  authMethods: ClientSnapshot["authMethods"];
  sessions: readonly SessionState[];
  stderr: string;
  revision: number;
}): ClientSnapshot {
  return Object.freeze({
    state: input.state,
    agentInfo: input.agentInfo,
    agentCapabilities: input.agentCapabilities,
    authMethods: input.authMethods,
    sessions: input.sessions.map((session) => ({
      sessionId: session.sessionId,
      kind: session.kind,
      parentSessionId: session.parent?.sessionId ?? null,
      title: session.title ?? session.parent?.subagents.get(session.sessionId)?.title ?? null,
      lifecycle: session.lifecycle,
    })),
    stderr: input.stderr,
    revision: input.revision,
  });
}
