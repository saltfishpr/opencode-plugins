import type { ConfigOption } from "../acp/index.js";
import type { AgentConfig } from "../config.js";
import { logDebug, logWarn } from "../log.js";
import { computeAgentProcessHash, type AcpClientPool } from "./client-pool.js";

const CACHE_TTL_MS = 10 * 60 * 1000;

export interface ProbedOption {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
}

export interface ProbedModel {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly thinkingLevels: readonly ProbedOption[];
  readonly defaultThinkingLevel: string | null;
}

export interface AgentProbeResult {
  readonly agentId: string;
  readonly probedAt: number;
  readonly models: readonly ProbedModel[];
  readonly defaultModel: string | null;
  readonly defaultThinkingLevel: string | null;
  readonly modes: readonly ProbedOption[];
  readonly defaultMode: string | null;
  readonly agentInfo: {
    readonly name: string;
    readonly version: string;
    readonly title: string | null;
  } | null;
  readonly capabilities: {
    readonly loadSession: boolean;
    readonly resumeSession: boolean;
    readonly closeSession: boolean;
  } | null;
  readonly note?: string;
  readonly error?: string;
}

interface CacheEntry {
  readonly agentId: string;
  readonly configHash: string;
  readonly result: AgentProbeResult;
}

function findSelectOption(
  options: readonly ConfigOption[],
  category: string,
): Extract<ConfigOption, { type: "select" }> | undefined {
  const byCategory = options.find(
    (option): option is Extract<ConfigOption, { type: "select" }> =>
      option.type === "select" && option.category === category,
  );
  if (byCategory !== undefined) {
    return byCategory;
  }
  return options.find(
    (option): option is Extract<ConfigOption, { type: "select" }> =>
      option.type === "select" && option.category === null && option.id === category,
  );
}

function toProbedOptions(option: Extract<ConfigOption, { type: "select" }> | undefined): ProbedOption[] {
  if (option === undefined) return [];
  return option.options.map((entry) => ({
    id: entry.value,
    name: entry.name,
    description: entry.description,
  }));
}

function computeCatalogHash(agent: AgentConfig): string {
  return JSON.stringify({
    process: computeAgentProcessHash(agent),
    defaultMode: agent.defaultMode,
    enabled: agent.enabled,
  });
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Probes ACP agents on demand for available models and per-model thinking levels,
 * caching results per `(agentId, configHash, cwd)` with concurrent deduplication.
 */
export class AgentCatalogService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<AgentProbeResult>>();

  constructor(
    private readonly cwd: string,
    private readonly pool: AcpClientPool,
  ) {}

  getCached(agent: AgentConfig): AgentProbeResult | undefined {
    const key = this.cacheKey(agent);
    const entry = this.cache.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.result.probedAt > CACHE_TTL_MS) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.result;
  }

  async probe(agent: AgentConfig, options?: { refresh?: boolean }): Promise<AgentProbeResult> {
    const key = this.cacheKey(agent);
    const configHash = computeCatalogHash(agent);

    if (options?.refresh !== true) {
      const cached = this.getCached(agent);
      if (cached !== undefined) {
        return cached;
      }
    }

    const pending = this.inflight.get(key);
    if (pending !== undefined) {
      return pending;
    }

    const promise = this.doProbe(agent)
      .then((result) => {
        if (result.error === undefined) {
          this.cache.set(key, { agentId: agent.id, configHash, result });
        }
        return result;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });

    this.inflight.set(key, promise);
    return promise;
  }

  invalidateForConfig(agents: readonly AgentConfig[]): void {
    const hashesById = new Map(agents.map((agent) => [agent.id, computeCatalogHash(agent)]));
    for (const [key, entry] of [...this.cache.entries()]) {
      const currentHash = hashesById.get(entry.agentId);
      if (currentHash === undefined || currentHash !== entry.configHash) {
        this.cache.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }

  private cacheKey(agent: AgentConfig): string {
    return `${agent.id}::${computeCatalogHash(agent)}::${this.cwd}`;
  }

  private async doProbe(agent: AgentConfig): Promise<AgentProbeResult> {
    const probedAt = Date.now();
    try {
      const client = await this.pool.acquireClient(agent);
      const session = await client.newSession({ cwd: this.cwd });

      try {
        // Capture initial snapshot before calling setModel() so switching away and back cannot pollute defaults.
        const initialSnapshot = session.getSnapshot();
        const modelOption = findSelectOption(initialSnapshot.configOptions, "model");
        const initialThoughtOption = findSelectOption(initialSnapshot.configOptions, "thought_level");
        const modeOption = findSelectOption(initialSnapshot.configOptions, "mode");

        const initialModelId = initialSnapshot.model ?? modelOption?.currentValue ?? null;
        const initialThoughtLevels = toProbedOptions(initialThoughtOption);
        const initialDefaultThought = initialSnapshot.thoughtLevel ?? initialThoughtOption?.currentValue ?? null;

        const modes: ProbedOption[] =
          modeOption !== undefined
            ? toProbedOptions(modeOption)
            : (initialSnapshot.modes?.availableModes.map((mode) => ({
                id: mode.id,
                name: mode.name,
                description: mode.description ?? null,
              })) ?? []);

        const models: ProbedModel[] = [];
        if (modelOption !== undefined) {
          for (const entry of modelOption.options) {
            if (entry.value === initialModelId) {
              models.push({
                id: entry.value,
                name: entry.name,
                description: entry.description,
                thinkingLevels: initialThoughtLevels,
                defaultThinkingLevel: initialDefaultThought,
              });
              continue;
            }

            try {
              await session.setModel(entry.value);
              const nextSnapshot = session.getSnapshot();
              const nextThoughtOption = findSelectOption(nextSnapshot.configOptions, "thought_level");
              models.push({
                id: entry.value,
                name: entry.name,
                description: entry.description,
                thinkingLevels: toProbedOptions(nextThoughtOption),
                defaultThinkingLevel: nextSnapshot.thoughtLevel ?? nextThoughtOption?.currentValue ?? null,
              });
            } catch (error) {
              logWarn(`acp:${agent.id}`, `could not probe thinking levels for model "${entry.value}": ${error}`);
              models.push({
                id: entry.value,
                name: entry.name,
                description: entry.description,
                thinkingLevels: [],
                defaultThinkingLevel: null,
              });
            }
          }
        }

        const agentInfo = client.agentInfo
          ? {
              name: client.agentInfo.name,
              version: client.agentInfo.version,
              title: client.agentInfo.title ?? null,
            }
          : null;

        const capabilities = client.agentCapabilities
          ? {
              loadSession: Boolean(client.agentCapabilities.loadSession),
              resumeSession: Boolean(client.agentCapabilities.sessionCapabilities?.resume),
              closeSession: Boolean(client.agentCapabilities.sessionCapabilities?.close),
            }
          : null;

        const note =
          models.length === 0
            ? "Agent does not expose selectable models via ACP session config options; omit model/thinking_level to use agent defaults."
            : undefined;

        return {
          agentId: agent.id,
          probedAt,
          models,
          defaultModel: initialModelId,
          defaultThinkingLevel: initialDefaultThought,
          modes,
          defaultMode: initialSnapshot.mode,
          agentInfo,
          capabilities,
          ...(note !== undefined ? { note } : {}),
        };
      } finally {
        if (client.isReady() && client.agentCapabilities?.sessionCapabilities?.close) {
          await client.closeSession(session.sessionId).catch((error: unknown) => {
            logDebug(`acp:${agent.id}`, `could not close probe session "${session.sessionId}": ${error}`);
          });
        }
      }
    } catch (error) {
      return {
        agentId: agent.id,
        probedAt,
        models: [],
        defaultModel: null,
        defaultThinkingLevel: null,
        modes: [],
        defaultMode: null,
        agentInfo: null,
        capabilities: null,
        error: formatError(error),
      };
    }
  }
}
