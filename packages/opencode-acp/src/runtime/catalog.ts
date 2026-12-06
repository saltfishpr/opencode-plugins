import type { ConfigOption } from "../acp/index.js";
import { delay } from "../async.js";
import type { AgentConfig } from "../config.js";
import { logDebug, logWarn } from "../log.js";
import { computeAgentProcessHash, type AcpClientPool } from "./client-pool.js";

const CACHE_TTL_MS = 10 * 60 * 1000;
const ERROR_CACHE_TTL_MS = 60_000;
const PROBE_NEW_SESSION_TIMEOUT_MS = 20_000;
const PROBE_CLOSE_SESSION_TIMEOUT_MS = 5_000;
const PROBE_SUMMARY_TIMEOUT_MS = 45_000;
const MAX_SANITIZED_ERROR_LENGTH = 500;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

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

export interface ProbeOptions {
  readonly refresh?: boolean;
  readonly includeThinkingLevels?: boolean;
  readonly useErrorCache?: boolean;
}

interface CacheEntry {
  readonly agentId: string;
  readonly configHash: string;
  readonly result: AgentProbeResult;
  readonly thinkingLevelsProbed: boolean;
}

interface ErrorCacheEntry {
  readonly agentId: string;
  readonly configHash: string;
  readonly result: AgentProbeResult;
}

interface ProbeOutcome {
  readonly result: AgentProbeResult;
  readonly thinkingLevelsProbed: boolean;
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
 * Strips ANSI escapes, redacts configured env secrets and common credential patterns,
 * normalizes whitespace, and truncates to a bounded summary suitable for UI display.
 */
export function sanitizeProbeError(error: unknown, agent: AgentConfig): string {
  let text = formatError(error).replace(ANSI_ESCAPE_PATTERN, "");

  const secretValues = Object.values(agent.env)
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secretValues) {
    text = text.replaceAll(secret, "[REDACTED]");
  }

  text = text
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password)(\s*[:=]\s*)\S+/gi, "$1$2[REDACTED]")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (text.length > MAX_SANITIZED_ERROR_LENGTH) {
    return `${text.slice(0, MAX_SANITIZED_ERROR_LENGTH - 1)}…`;
  }
  return text;
}

/**
 * Probes ACP agents on demand for available models and per-model thinking levels,
 * caching results per `(agentId, configHash, cwd)` with concurrent deduplication.
 */
export class AgentCatalogService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly errorCache = new Map<string, ErrorCacheEntry>();
  private readonly inflight = new Map<string, Promise<AgentProbeResult>>();

  constructor(
    private readonly cwd: string,
    private readonly pool: AcpClientPool,
  ) {}

  getCached(agent: AgentConfig, options?: { includeThinkingLevels?: boolean }): AgentProbeResult | undefined {
    const key = this.cacheKey(agent);
    const entry = this.cache.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.result.probedAt > CACHE_TTL_MS) {
      this.cache.delete(key);
      return undefined;
    }
    const includeThinkingLevels = options?.includeThinkingLevels ?? true;
    if (includeThinkingLevels && !entry.thinkingLevelsProbed) {
      return undefined;
    }
    return entry.result;
  }

  async probe(agent: AgentConfig, options?: ProbeOptions): Promise<AgentProbeResult> {
    const key = this.cacheKey(agent);
    const configHash = computeCatalogHash(agent);
    const refresh = options?.refresh === true;
    const includeThinkingLevels = options?.includeThinkingLevels ?? true;
    const useErrorCache = options?.useErrorCache === true;

    if (!refresh) {
      const cached = this.getCached(agent, { includeThinkingLevels });
      if (cached !== undefined) {
        return cached;
      }
      if (useErrorCache) {
        const errorEntry = this.errorCache.get(key);
        if (errorEntry !== undefined) {
          if (Date.now() - errorEntry.result.probedAt > ERROR_CACHE_TTL_MS) {
            this.errorCache.delete(key);
          } else {
            return errorEntry.result;
          }
        }
      }
    }

    const fullKey = `${key}::full`;
    const summaryKey = `${key}::summary`;
    const inflightKey = includeThinkingLevels ? fullKey : summaryKey;

    const pending = includeThinkingLevels
      ? this.inflight.get(fullKey)
      : (this.inflight.get(fullKey) ?? this.inflight.get(summaryKey));
    if (pending !== undefined) {
      return pending;
    }

    const promise = this.doProbe(agent, includeThinkingLevels)
      .then(({ result, thinkingLevelsProbed }) => {
        if (result.error === undefined) {
          this.errorCache.delete(key);
          const existing = this.cache.get(key);
          const existingIsFreshFull =
            existing !== undefined &&
            existing.thinkingLevelsProbed &&
            Date.now() - existing.result.probedAt <= CACHE_TTL_MS;
          if (thinkingLevelsProbed || refresh || !existingIsFreshFull) {
            this.cache.set(key, { agentId: agent.id, configHash, result, thinkingLevelsProbed });
          }
        } else {
          this.errorCache.set(key, { agentId: agent.id, configHash, result });
        }
        return result;
      })
      .finally(() => {
        if (this.inflight.get(inflightKey) === promise) {
          this.inflight.delete(inflightKey);
        }
      });

    this.inflight.set(inflightKey, promise);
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
    for (const [key, entry] of [...this.errorCache.entries()]) {
      const currentHash = hashesById.get(entry.agentId);
      if (currentHash === undefined || currentHash !== entry.configHash) {
        this.errorCache.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
    this.errorCache.clear();
  }

  private cacheKey(agent: AgentConfig): string {
    return `${agent.id}::${computeCatalogHash(agent)}::${this.cwd}`;
  }

  private async doProbe(agent: AgentConfig, includeThinkingLevels: boolean): Promise<ProbeOutcome> {
    const probedAt = Date.now();
    if (includeThinkingLevels) {
      return this.doProbeInner(agent, true, probedAt);
    }

    const timeoutController = new AbortController();
    const probePromise = this.doProbeInner(agent, false, probedAt);
    const timeoutPromise = delay(PROBE_SUMMARY_TIMEOUT_MS, timeoutController.signal).then((): ProbeOutcome => ({
      result: this.errorResult(agent.id, probedAt, `Probe timed out after ${PROBE_SUMMARY_TIMEOUT_MS}ms`),
      thinkingLevelsProbed: false,
    }));

    try {
      return await Promise.race([probePromise, timeoutPromise]);
    } finally {
      timeoutController.abort();
    }
  }

  private async doProbeInner(
    agent: AgentConfig,
    includeThinkingLevels: boolean,
    probedAt: number,
  ): Promise<ProbeOutcome> {
    try {
      const client = await this.pool.acquireClient(agent);
      const session = await client.newSession(
        includeThinkingLevels ? { cwd: this.cwd } : { cwd: this.cwd, timeoutMs: PROBE_NEW_SESSION_TIMEOUT_MS },
      );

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

            if (!includeThinkingLevels) {
              models.push({
                id: entry.value,
                name: entry.name,
                description: entry.description,
                thinkingLevels: [],
                defaultThinkingLevel: null,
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

        const thinkingLevelsProbed =
          includeThinkingLevels || modelOption === undefined || modelOption.options.length <= 1;

        return {
          result: {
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
          },
          thinkingLevelsProbed,
        };
      } finally {
        if (client.isReady() && client.agentCapabilities?.sessionCapabilities?.close) {
          const closePromise = client.closeSession(session.sessionId).catch((error: unknown) => {
            logDebug(`acp:${agent.id}`, `could not close probe session "${session.sessionId}": ${error}`);
          });
          if (includeThinkingLevels) {
            await closePromise;
          } else {
            const closeTimeoutController = new AbortController();
            try {
              await Promise.race([closePromise, delay(PROBE_CLOSE_SESSION_TIMEOUT_MS, closeTimeoutController.signal)]);
            } finally {
              closeTimeoutController.abort();
            }
          }
        }
      }
    } catch (error) {
      return {
        result: this.errorResult(agent.id, probedAt, formatError(error)),
        thinkingLevelsProbed: false,
      };
    }
  }

  private errorResult(agentId: string, probedAt: number, error: string): AgentProbeResult {
    return {
      agentId,
      probedAt,
      models: [],
      defaultModel: null,
      defaultThinkingLevel: null,
      modes: [],
      defaultMode: null,
      agentInfo: null,
      capabilities: null,
      error,
    };
  }
}
