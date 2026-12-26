import type { TimelineItem } from "../../acp/index.js";
import { logWarn } from "../../log.js";
import { createLocalImageStore } from "./local-image-store.js";
import type {
  AdapterSessionContext,
  AgentAdapter,
  AgentMatchContext,
  LocalImageStore,
  ResolvedTimelineProjector,
  TimelineProjector,
} from "./types.js";

function describeAdapterError(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function commandBasename(command: string): string {
  const trimmed = command.trim();
  const segment = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return segment.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
}

function matchesAgentInfoName(adapter: AgentAdapter, ctx: AgentMatchContext): boolean {
  const names = adapter.match.agentInfoNames;
  if (names === undefined || names.length === 0) return false;
  const actual = ctx.agentInfo?.name;
  if (actual === undefined) return false;
  const normalized = normalizeName(actual);
  return names.some((name) => normalizeName(name) === normalized);
}

function matchesCommand(adapter: AgentAdapter, ctx: AgentMatchContext): boolean {
  const commands = adapter.match.commands;
  if (commands === undefined || commands.length === 0) return false;
  const command = ctx.agentConfig?.command.trim();
  if (command === undefined || command.length === 0) return false;
  const base = commandBasename(command);
  return commands.some((candidate) => commandBasename(candidate) === base);
}

function matchesAgentId(adapter: AgentAdapter, ctx: AgentMatchContext): boolean {
  if (ctx.agentInfo !== null) return false;
  if (ctx.agentConfig !== undefined && ctx.agentConfig.command.trim().length > 0) return false;
  const ids = adapter.match.agentIds;
  if (ids === undefined || ids.length === 0) return false;
  return ids.includes(ctx.agentId);
}

function createNoopProjector(adapterId: string | null = null): ResolvedTimelineProjector {
  return {
    adapterId,
    isNoop: true,
    projectItem: (item) => item,
    dispose: () => {},
  };
}

export class AgentAdapterRegistry {
  private readonly adapters: AgentAdapter[];

  constructor(adapters: readonly AgentAdapter[] = []) {
    this.adapters = [...adapters];
  }

  register(adapter: AgentAdapter): void {
    this.adapters.push(adapter);
  }

  resolve(ctx: AgentMatchContext): AgentAdapter | undefined {
    const tiers = [matchesAgentInfoName, matchesCommand, matchesAgentId];
    for (const matchesTier of tiers) {
      for (const adapter of this.adapters) {
        if (!matchesTier(adapter, ctx)) continue;
        if (this.allows(adapter, ctx)) return adapter;
      }
    }
    return undefined;
  }

  createSessionProjector(
    ctx: Omit<AdapterSessionContext, "getLocalImageStore"> & {
      readonly getLocalImageStore?: AdapterSessionContext["getLocalImageStore"];
    },
  ): ResolvedTimelineProjector {
    const adapter = this.resolve(ctx);
    if (adapter === undefined) {
      return createNoopProjector();
    }
    if (adapter.createTimelineProjector === undefined) {
      return createNoopProjector(adapter.id);
    }

    let store: LocalImageStore | undefined;
    const sessionCtx: AdapterSessionContext = {
      ...ctx,
      getLocalImageStore: () => {
        if (store === undefined) {
          store = createLocalImageStore(ctx.cwd);
        }
        return store;
      },
    };

    let projector: TimelineProjector;
    try {
      projector = adapter.createTimelineProjector(sessionCtx);
    } catch (error) {
      logWarn("acp", `could not create timeline projector for adapter "${adapter.id}": ${describeAdapterError(error)}`);
      store?.clear();
      return createNoopProjector(adapter.id);
    }

    const projectToolCall = projector.projectToolCall;
    const isNoop = projectToolCall === undefined;

    return {
      adapterId: adapter.id,
      isNoop,
      projectItem: (item: TimelineItem): TimelineItem => {
        if (item.type !== "tool_call" || projectToolCall === undefined) return item;
        try {
          return projectToolCall.call(projector, item);
        } catch (error) {
          logWarn(
            "acp",
            `timeline projector "${adapter.id}" failed to project a tool call: ${describeAdapterError(error)}`,
          );
          return item;
        }
      },
      dispose: () => {
        try {
          projector.dispose?.();
        } catch (error) {
          logWarn("acp", `timeline projector "${adapter.id}" failed to dispose: ${describeAdapterError(error)}`);
        } finally {
          try {
            store?.clear();
          } catch (error) {
            logWarn(
              "acp",
              `could not clear local image store for adapter "${adapter.id}": ${describeAdapterError(error)}`,
            );
          }
        }
      },
    };
  }

  private allows(adapter: AgentAdapter, ctx: AgentMatchContext): boolean {
    if (adapter.matches === undefined) return true;
    try {
      return adapter.matches(ctx);
    } catch (error) {
      logWarn("acp", `adapter "${adapter.id}" failed to match session: ${describeAdapterError(error)}`);
      return false;
    }
  }
}
