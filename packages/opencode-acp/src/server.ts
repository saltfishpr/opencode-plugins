import type { Plugin } from "@opencode/plugin";

import { ConfigSchema, EMPTY_CONFIG, type AgentConfig, type Config } from "./config.js";
import { AcpLocation } from "./location.js";
import { logError, logWarn, setLogLevel, type LogLevel } from "./log.js";
import { AGENT_ID, type AgentInput, type MutationResult, type SettingsView } from "./rpc.js";

const SETTINGS_KEY = "acp/settings";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Locations on one server share a committed settings snapshot and a write queue. */
export class AcpServer {
  private config?: Config;
  private queue: Promise<void> = Promise.resolve();
  private readonly locations = new Set<AcpLocation>();
  private readonly configListeners = new Set<(config: Config) => void>();

  /** Registers a location; the first one loads settings before it starts. */
  async acquire(location: AcpLocation): Promise<void> {
    await this.enqueue(async () => {
      if (this.locations.size === 0) {
        try {
          await this.load(location.context);
        } catch {
          // Register the RPC so the settings page can report and retry a failed read.
          logError("acp", "Could not read ACP settings.");
        }
      }
      this.locations.add(location);
    });
  }

  /** Unregisters a location; the last one releases process-wide state. */
  async release(location: AcpLocation): Promise<void> {
    await this.enqueue(async () => {
      this.locations.delete(location);
      if (this.locations.size !== 0) return;
      this.config = undefined;
    });
  }

  /** Serializes work that must not interleave with a settings write. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private async load(ctx: Plugin.Context): Promise<Config> {
    if (this.config === undefined) {
      const value = await ctx.storage.get(SETTINGS_KEY);
      this.config = value === undefined ? EMPTY_CONFIG : ConfigSchema.parse(value);
      setLogLevel(this.config.logLevel);
    }
    return this.config;
  }

  /** Subscribes to committed settings updates across all locations on this server. */
  onConfigChanged(listener: (config: Config) => void): () => void {
    this.configListeners.add(listener);
    return () => {
      this.configListeners.delete(listener);
    };
  }

  async getAgents(ctx: Plugin.Context): Promise<readonly AgentConfig[]> {
    const config = this.config ?? (await this.enqueue(() => this.load(ctx)));
    return config.agents;
  }

  async getAgent(ctx: Plugin.Context, id: string): Promise<AgentConfig | undefined> {
    const agents = await this.getAgents(ctx);
    return agents.find((agent) => agent.id === id);
  }

  private toView(config: Config): SettingsView {
    return {
      revision: config.revision,
      agents: config.agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        command: agent.command,
        args: [...agent.args],
        enabled: agent.enabled,
        envKeys: Object.keys(agent.env),
      })),
      logLevel: config.logLevel,
    };
  }

  async settings(ctx: Plugin.Context): Promise<SettingsView> {
    const config = this.config ?? (await this.enqueue(() => this.load(ctx)));
    return this.toView(config);
  }

  private mutate(
    ctx: Plugin.Context,
    revision: number,
    update: (config: Config) => Config | MutationResult | Promise<Config | MutationResult>,
  ): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const current = await this.load(ctx);
        if (revision !== current.revision) return { status: "conflict", settings: this.toView(current) };
        const draft = await update(current);
        if ("status" in draft) return draft;
        if (draft !== current) {
          const next = { ...draft, revision: revision + 1 };
          await ctx.storage.set(SETTINGS_KEY, next);
          this.config = next;
          setLogLevel(next.logLevel);
          this.notifyConfigChanged(next);
        }
        return { status: "ok", settings: this.toView(this.config ?? current) };
      } catch {
        logError("acp", "Could not update ACP settings.");
        return { status: "saveFailed" };
      }
    });
  }

  saveAgent(ctx: Plugin.Context, revision: number, create: boolean, input: AgentInput): Promise<MutationResult> {
    return this.mutate(ctx, revision, (config) => {
      const previous = config.agents.find((agent) => agent.id === input.id);
      if (create && previous) return { status: "duplicate", field: "id" };
      if (!create && !previous) return { status: "notFound" };
      if (!AGENT_ID.test(input.id)) return { status: "invalid", field: "id" };
      const name = input.name.trim();
      const command = input.command.trim();
      if (!name || name.includes("\0")) return { status: "invalid", field: "name" };
      if (!command || command.includes("\0")) return { status: "invalid", field: "command" };
      if (input.args.some((arg) => arg.includes("\0"))) return { status: "invalid", field: "args" };

      const env: Record<string, string> = Object.create(null);
      for (const [key, value] of Object.entries(input.env)) {
        const resolved = value ?? previous?.env[key];
        if (!ENV_NAME.test(key) || typeof resolved !== "string" || resolved.includes("\0"))
          return { status: "invalid", field: "env" };
        env[key] = resolved;
      }

      const next: AgentConfig = {
        id: input.id,
        name,
        command,
        args: input.args,
        env,
        enabled: previous?.enabled ?? true,
        defaultMode: previous?.defaultMode ?? "",
      };
      const agents = create
        ? [...config.agents, next]
        : config.agents.map((agent) => (agent === previous ? next : agent));
      return { ...config, agents };
    });
  }

  removeAgent(ctx: Plugin.Context, revision: number, id: string): Promise<MutationResult> {
    return this.mutate(ctx, revision, (config) => {
      const agents = config.agents.filter((agent) => agent.id !== id);
      return agents.length === config.agents.length ? { status: "notFound" } : { ...config, agents };
    });
  }

  setEnabled(ctx: Plugin.Context, revision: number, id: string, enabled: boolean): Promise<MutationResult> {
    return this.mutate(ctx, revision, (config) => {
      const previous = config.agents.find((agent) => agent.id === id);
      if (!previous) return { status: "notFound" };
      if (previous.enabled === enabled) return config;
      return { ...config, agents: config.agents.map((agent) => (agent === previous ? { ...agent, enabled } : agent)) };
    });
  }

  setLogLevel(ctx: Plugin.Context, revision: number, logLevel: LogLevel): Promise<MutationResult> {
    return this.mutate(ctx, revision, (config) => (config.logLevel === logLevel ? config : { ...config, logLevel }));
  }

  private notifyConfigChanged(config: Config): void {
    for (const listener of [...this.configListeners]) {
      try {
        listener(config);
      } catch (error) {
        logWarn("acp", `config change listener failed: ${error}`);
      }
    }
  }
}
