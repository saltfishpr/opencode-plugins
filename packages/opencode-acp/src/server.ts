import { randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { ConfigSchema, EMPTY_CONFIG, type AgentConfig, type Config } from "./config.js";
import { logError, setLogLevel, type LogLevel } from "./log.js";
import { AGENT_ID, type AgentInput, type MutationResult, type SettingsView } from "./rpc.js";
import { findExecutable } from "./agent/catalog.js";
import { AcpLocation } from "./location.js";
import { AgentRegistry } from "./agent/registry.js";
import { ReverseRequestDispatcher } from "./interaction/reverse-requests.js";

const SETTINGS_KEY = "acp/settings";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Locations on one server share a committed settings snapshot and a write queue. */
export class AcpServer {
  readonly runID = randomUUID();
  readonly dispatcher = new ReverseRequestDispatcher();
  readonly registry = new AgentRegistry(this.dispatcher);

  private config?: Config;
  private queue: Promise<void> = Promise.resolve();
  private readonly locations = new Set<AcpLocation>();
  private readonly onExit = () => this.registry.dispose();

  get agents(): readonly AgentConfig[] {
    return this.config?.agents ?? [];
  }

  async attach(ctx: Plugin.Context): Promise<AcpLocation> {
    return AcpLocation.open(this, ctx);
  }

  /** Registers a location; the first one loads settings before it starts. */
  async acquire(location: AcpLocation): Promise<void> {
    await this.enqueue(async () => {
      if (this.locations.size === 0) {
        process.on("exit", this.onExit);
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

      process.off("exit", this.onExit);
      this.dispatcher.clear();
      this.registry.dispose();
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
      this.registry.reconcile(this.config.agents);
    }
    return this.config;
  }

  async settings(ctx: Plugin.Context, refresh = false): Promise<SettingsView> {
    const config = this.config ?? (await this.enqueue(() => this.load(ctx)));
    const directory = ctx.location.directory;

    return {
      revision: config.revision,
      agents: config.agents.map((agent) => {
        const connection = this.registry.connection(agent.id);
        const executable = findExecutable(agent);
        const status = !agent.enabled
          ? "disabled"
          : executable === undefined
            ? "missing"
            : (connection?.status(directory) ?? "missing");

        if (refresh && agent.enabled && executable !== undefined && status === "discovering") {
          this.registry.refresh(agent, directory);
        }

        const catalog = connection?.catalog(directory);
        return {
          id: agent.id,
          name: agent.name,
          command: agent.command,
          args: [...agent.args],
          enabled: agent.enabled,
          envKeys: Object.keys(agent.env),
          status,
          failure: connection?.failure(directory) ?? "",
          modes: [...(catalog?.modes ?? [])],
          defaultMode: agent.defaultMode || catalog?.defaultMode || "",
        };
      }),
      logLevel: config.logLevel,
    };
  }

  private mutate(
    ctx: Plugin.Context,
    revision: number,
    update: (config: Config) => Config | MutationResult | Promise<Config | MutationResult>,
  ): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const current = await this.load(ctx);
        if (revision !== current.revision) return { status: "conflict" };
        const draft = await update(current);
        if ("status" in draft) return draft;
        if (draft !== current) {
          const next = { ...draft, revision: revision + 1 };
          await ctx.storage.set(SETTINGS_KEY, next);
          this.config = next;
          setLogLevel(next.logLevel);
          this.registry.reconcile(next.agents);
        }
        return { status: "ok" };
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
        defaultMode: input.defaultMode ?? previous?.defaultMode ?? "",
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

  setDefaultMode(ctx: Plugin.Context, revision: number, id: string, defaultMode: string): Promise<MutationResult> {
    return this.mutate(ctx, revision, (config) => {
      const previous = config.agents.find((agent) => agent.id === id);
      if (!previous) return { status: "notFound" };
      const next = defaultMode.trim();
      if (next.includes("\0")) return { status: "invalid" };
      if (next === previous.defaultMode) return config;
      return {
        ...config,
        agents: config.agents.map((agent) => (agent === previous ? { ...agent, defaultMode: next } : agent)),
      };
    });
  }

  refreshAgent(ctx: Plugin.Context, id: string): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const config = await this.load(ctx);
        const agent = config.agents.find((item) => item.id === id);
        if (agent === undefined) return { status: "notFound" };
        if (!agent.enabled) return { status: "conflict" };
        this.registry.refresh(agent, ctx.location.directory, true);
        return { status: "ok" };
      } catch {
        return { status: "saveFailed" };
      }
    });
  }

  setLogLevel(ctx: Plugin.Context, revision: number, logLevel: LogLevel): Promise<MutationResult> {
    return this.mutate(ctx, revision, (config) => (config.logLevel === logLevel ? config : { ...config, logLevel }));
  }
}
