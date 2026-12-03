import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionOutcome,
  RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  AcpAuthRequiredError,
  AcpClient,
  AcpInitializeTimeoutError,
  AcpProcessExitedError,
  AcpSpawnError,
  AcpTimeoutError,
  type ConfigOption,
  type HostContext,
  type SessionOptionsSnapshot,
} from "../acp/index.js";
import { launchFingerprint, type AgentConfig } from "../config.js";
import type { TurnContext } from "../interaction/permission.js";
import { logDebug, logError, logInfo, logWarn } from "../log.js";

/**
 * Catalog discovery uses the server process directory because a connection is
 * shared by every OpenCode location.
 */
const DISCOVERY_CWD = process.cwd();

const CatalogThoughtSchema = z
  .object({
    value: z.string(),
    name: z.string(),
  })
  .readonly();

const CatalogModelSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    thoughts: z.array(CatalogThoughtSchema).readonly(),
    /** `thought_level.currentValue` after selecting this model on a fresh session. */
    defaultThought: z.string().optional(),
  })
  .readonly();

const CatalogModeSchema = z
  .object({
    value: z.string(),
    name: z.string(),
  })
  .readonly();

/** The model and mode catalog learned from an ACP session. */
const CatalogSchema = z
  .object({
    models: z.array(CatalogModelSchema).readonly(),
    /** Model the agent selected when the discovery session was created. */
    defaultModel: z.string().optional(),
    /** Modes the agent offers for a new session. */
    modes: z.array(CatalogModeSchema).readonly().default([]),
    /** Mode the agent selected when the discovery session was created. */
    defaultMode: z.string().optional(),
  })
  .readonly();

type CatalogThought = z.infer<typeof CatalogThoughtSchema>;
type CatalogModel = z.infer<typeof CatalogModelSchema>;
type CatalogMode = z.infer<typeof CatalogModeSchema>;
export type Catalog = z.infer<typeof CatalogSchema>;

/** Why an agent did not produce a usable catalog. */
export type CatalogFailure = "login" | "exited" | "timeout" | "spawn" | "discovery" | "noModels";

/** The catalog an agent last reported, kept while a newer discovery runs or fails. */
export type CatalogState =
  | { readonly status: "discovering"; readonly catalog?: Catalog }
  | { readonly status: "ready"; readonly catalog: Catalog }
  | { readonly status: "failed"; readonly reason: CatalogFailure; readonly catalog?: Catalog };

interface AgentCapabilities {
  readonly image: boolean;
  readonly audio: boolean;
  readonly embeddedContext: boolean;
}

/** A running turn on one location, used to answer the agent's reverse requests. */
export interface ActiveTurnRegistration {
  readonly turn: TurnContext;
  readonly requestPermission: (
    params: RequestPermissionRequest,
    turn: TurnContext,
  ) => Promise<RequestPermissionOutcome>;
  readonly requestElicitation: (
    params: CreateElicitationRequest,
    turn: TurnContext,
  ) => Promise<CreateElicitationResponse>;
}

/**
 * The turns currently running on one Agent connection. ACP session IDs are
 * unique inside a connection, so a single map is enough.
 */
class ActiveTurns {
  private readonly registrations = new Map<string, ActiveTurnRegistration>();

  get size(): number {
    return this.registrations.size;
  }

  register(acpSessionID: string, registration: ActiveTurnRegistration): () => void {
    this.registrations.set(acpSessionID, registration);
    return () => {
      if (this.registrations.get(acpSessionID) === registration) {
        this.registrations.delete(acpSessionID);
      }
    };
  }

  clear(): void {
    this.registrations.clear();
  }

  routePermission(
    client: AcpClient,
    params: RequestPermissionRequest,
    hostCtx: HostContext,
  ): Promise<RequestPermissionOutcome> {
    const registration = this.ancestorFor(params.sessionId, client);
    if (registration === undefined) return Promise.resolve({ outcome: "cancelled" });

    const parentTurn = withSignal(registration.turn, hostCtx.signal);
    // 只在子工作区位于父目录内时相对化；越界路径保留为绝对路径。
    const requestingSession = client.getSession(params.sessionId);
    const childCwd = requestingSession?.kind === "subagent" ? requestingSession.getSnapshot().cwd : undefined;
    const turn =
      childCwd !== undefined && withinDirectory(parentTurn.cwd, childCwd)
        ? { ...parentTurn, cwd: childCwd }
        : parentTurn;
    return registration.requestPermission(params, turn);
  }

  routeElicitation(
    client: AcpClient,
    params: CreateElicitationRequest,
    hostCtx: HostContext,
  ): Promise<CreateElicitationResponse> {
    const sessionID = hostCtx.sessionId;
    if (sessionID === undefined) return Promise.resolve({ action: "decline" });

    const registration = this.ancestorFor(sessionID, client);
    if (registration === undefined) return Promise.resolve({ action: "decline" });

    const turn = withSignal(registration.turn, hostCtx.signal);
    return registration.requestElicitation(params, turn);
  }

  private ancestorFor(acpSessionID: string, client: AcpClient): ActiveTurnRegistration | undefined {
    const visited = new Set<string>();
    let ancestor: string | null = acpSessionID;

    while (ancestor !== null && !visited.has(ancestor)) {
      visited.add(ancestor);
      const registration = this.registrations.get(ancestor);
      if (registration !== undefined) return registration;
      ancestor = client.getSession(ancestor)?.parentSessionId ?? null;
    }
    return undefined;
  }
}

/**
 * One configured Agent connection: the shared `AcpClient` process, its
 * capabilities, its model/mode catalog and the active turns of every ACP
 * session on that connection.
 */
export class AgentConnection {
  readonly id: string;
  readonly executable: string;
  readonly launchFingerprint: string;
  readonly turns = new ActiveTurns();

  private config: AgentConfig;
  private client: AcpClient | undefined;
  private starting: Promise<AcpClient> | undefined;
  private closed = false;
  private paused = false;
  private activeAdmissions = 0;
  private reportedCapabilities: AgentCapabilities | undefined;
  private catalogState: CatalogState = { status: "discovering" };
  private catalogStart: Promise<void> | undefined;
  private readonly flights = new Map<string, Promise<unknown>>();

  constructor(
    agent: AgentConfig,
    executable: string,
    private readonly options: { readonly onChange?: () => void } = {},
  ) {
    this.id = agent.id;
    this.config = agent;
    this.executable = executable;
    this.launchFingerprint = launchFingerprint(agent);
  }

  /** The current launch config. Name and default mode may change without a restart. */
  get agent(): AgentConfig {
    return this.config;
  }

  get current(): AcpClient | undefined {
    return this.client;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get isBusy(): boolean {
    return this.turns.size !== 0 || this.activeAdmissions !== 0;
  }

  get capabilities(): AgentCapabilities | undefined {
    const prompt = this.client?.agentCapabilities?.promptCapabilities;
    if (prompt === undefined) return undefined;
    return {
      image: prompt.image === true,
      audio: prompt.audio === true,
      embeddedContext: prompt.embeddedContext === true,
    };
  }

  /** The last catalog this agent reported, kept even while a retry runs or fails. */
  catalog(): Catalog | undefined {
    return this.catalogState.catalog;
  }

  catalogStatus(): CatalogState["status"] {
    return this.catalogState.status;
  }

  catalogFailure(): CatalogFailure | undefined {
    return this.catalogState.status === "failed" ? this.catalogState.reason : undefined;
  }

  updateAgent(agent: AgentConfig): void {
    this.config = agent;
  }

  /** Marks a turn that has acquired its session lock but has not registered yet. */
  beginAdmission(): void {
    this.activeAdmissions += 1;
  }

  endAdmission(): void {
    this.activeAdmissions = Math.max(0, this.activeAdmissions - 1);
  }

  /** Pauses new turns only if this connection has no running turn. */
  pause(): boolean {
    if (this.isBusy) return false;
    this.paused = true;
    return true;
  }

  resume(): void {
    this.paused = false;
  }

  async ensureClient(): Promise<AcpClient> {
    if (this.closed) throw new Error(`agent ${this.id} was closed`);

    const client = this.client;
    if (client !== undefined && client.state === "ready") return client;
    if (this.starting !== undefined) return this.starting;

    if (client !== undefined) {
      await client.dispose().catch(() => {});
      this.client = undefined;
    }

    const starting = this.startClient().finally(() => {
      if (this.starting === starting) this.starting = undefined;
    });
    this.starting = starting;

    const next = await starting;
    if (this.closed) {
      await next.dispose().catch(() => {});
      throw new Error(`agent ${this.id} was closed`);
    }
    this.client = next;
    this.reportCapabilities();
    return next;
  }

  /**
   * Discovers the model/mode catalog once per connection. A failed attempt may
   * be retried; a ready catalog is never refreshed in place.
   */
  ensureCatalog(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.catalogState.status === "ready") return Promise.resolve();
    if (this.catalogStart !== undefined) return this.catalogStart;

    const run = this.runCatalogDiscovery().finally(() => {
      if (this.catalogStart === run) this.catalogStart = undefined;
    });
    this.catalogStart = run;
    return run;
  }

  /**
   * Runs `start` unless an operation with the same key is already running on
   * this connection; concurrent callers then share its result.
   */
  singleFlight<T>(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing !== undefined) return existing as Promise<T>;

    const run = start().finally(() => {
      if (this.flights.get(key) === run) this.flights.delete(key);
    });
    this.flights.set(key, run);
    return run;
  }

  close(): void {
    this.closed = true;
    this.paused = false;
    this.activeAdmissions = 0;
    this.turns.clear();
    void this.client?.dispose().catch(() => {});
    this.client = undefined;
    if (this.starting !== undefined) {
      void this.starting.then(
        (client) => client.dispose(),
        () => {},
      );
    }
  }

  private startClient(): Promise<AcpClient> {
    const client: AcpClient = new AcpClient({
      command: this.executable,
      args: [...this.config.args],
      env: this.config.env,
      clientInfo: { name: "opencode-acp", version: "0.1.0" },
      experimental: { unstable: true },
      logger: {
        debug: (value) => logDebug("acp", value),
        info: (value) => logInfo("acp", value),
        warn: (value) => logWarn("acp", value),
        error: (value) => logError("acp", value),
      },
      host: {
        permission: (params, hostCtx) => this.turns.routePermission(client, params, hostCtx),
        elicitation: {
          modes: ["form"],
          create: (params, hostCtx) => this.turns.routeElicitation(client, params, hostCtx),
        },
        // Declares `session.notices`; notices are projected through session.subscribe.
        notice: () => {},
      },
    });
    return client.start().then(() => client);
  }

  private reportCapabilities(): void {
    const next = this.capabilities;
    const previous = this.reportedCapabilities;
    if (
      previous?.image === next?.image &&
      previous?.audio === next?.audio &&
      previous?.embeddedContext === next?.embeddedContext
    ) {
      return;
    }

    this.reportedCapabilities = next;
    this.options.onChange?.();
  }

  private async runCatalogDiscovery(): Promise<void> {
    const previous = this.catalogState.catalog;
    this.catalogState = { status: "discovering", ...(previous === undefined ? {} : { catalog: previous }) };

    try {
      const client = await this.ensureClient();
      const catalog = await discoverCatalog(client, DISCOVERY_CWD);
      if (this.closed) return;

      if (catalog.models.length === 0) {
        this.catalogState = {
          status: "failed",
          reason: "noModels",
          ...(previous === undefined ? {} : { catalog: previous }),
        };
        logWarn("acp", `${this.id} did not report any models in ${DISCOVERY_CWD}`);
        this.options.onChange?.();
        return;
      }

      this.catalogState = { status: "ready", catalog };
      logInfo("acp", `${this.id} offers ${catalog.models.length} models in ${DISCOVERY_CWD}`);
      this.options.onChange?.();
    } catch (error) {
      if (this.closed) return;

      this.catalogState = {
        status: "failed",
        reason: catalogFailureOf(error),
        ...(previous === undefined ? {} : { catalog: previous }),
      };
      logWarn("acp", `Model discovery failed for ${this.id} in ${DISCOVERY_CWD}: ${message(error)}`);
      this.options.onChange?.();
    }
  }
}

/** Resolve against the selected server's PATH without running the executable. */
export function findExecutable(agent: AgentConfig): string | undefined {
  const { command } = agent;
  const paths =
    command.includes("/") || command.includes("\\")
      ? [resolve(command)]
      : (agent.env["PATH"] ?? process.env["PATH"] ?? "")
          .split(delimiter)
          .filter(Boolean)
          .map((directory) => resolve(directory, command));
  const extensions =
    process.platform === "win32" && !/\.[^/\\]+$/.test(command)
      ? (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";")
      : [""];

  for (const path of paths) {
    for (const extension of extensions) {
      const candidate = `${path}${extension}`;
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

/**
 * Finds a `select` option by semantic category, falling back to its ID for
 * agents that do not report categories.
 */
export function selectConfigOption(
  options: readonly ConfigOption[],
  category: string,
): Extract<ConfigOption, { type: "select" }> | undefined {
  const byCategory = options.find((option) => option.type === "select" && option.category === category);
  if (byCategory?.type === "select") return byCategory;

  const byId = options.find((option) => option.type === "select" && option.id === category);
  return byId?.type === "select" ? byId : undefined;
}

/**
 * Reads the modes a fresh session starts with, from either the config option or
 * the legacy mode state.
 */
export function catalogModes(snapshot: SessionOptionsSnapshot): { modes: CatalogMode[]; defaultMode?: string } {
  if (snapshot.hasConfigOptions) {
    const option = selectConfigOption(snapshot.configOptions, "mode");
    if (option === undefined) return { modes: [] };
    return {
      modes: option.options.map(({ value, name }) => ({ value, name })),
      ...(option.currentValue.length === 0 ? {} : { defaultMode: option.currentValue }),
    };
  }

  if (snapshot.modes === null) return { modes: [] };
  return {
    modes: snapshot.modes.availableModes.map(({ id, name }) => ({ value: id, name })),
    ...(snapshot.modes.currentModeId.length === 0 ? {} : { defaultMode: snapshot.modes.currentModeId }),
  };
}

/**
 * Creates a temporary ACP session, reads the model/mode catalog and closes the
 * session. It borrows the shared `AcpClient`; it does not own a process.
 */
async function discoverCatalog(client: AcpClient, cwd: string): Promise<Catalog> {
  const session = await client.newSession({ cwd });
  try {
    const initial = session.getSnapshot();
    const modeInfo = catalogModes(initial);
    const modelOption = selectConfigOption(initial.configOptions, "model");
    if (modelOption === undefined) return { models: [], ...modeInfo };

    const defaultModel = modelOption.currentValue;
    const models: CatalogModel[] = [];

    for (const value of modelOption.options) {
      await session.setConfigOption(modelOption.id, value.value);
      const snapshot = session.getSnapshot();
      const thoughts = selectConfigOption(snapshot.configOptions, "thought_level");
      models.push({
        id: value.value,
        name: value.name,
        ...(value.description === null ? {} : { description: value.description }),
        thoughts: catalogThoughts(thoughts),
        ...(thoughts === undefined ? {} : { defaultThought: thoughts.currentValue }),
      });
    }

    return { models, defaultModel, ...modeInfo };
  } finally {
    await releaseSession(client, session.sessionId);
  }
}

function catalogThoughts(option: Extract<ConfigOption, { type: "select" }> | undefined): CatalogThought[] {
  if (option === undefined) return [];
  return option.options.map((value) => ({ value: value.value, name: value.name }));
}

function catalogFailureOf(error: unknown): CatalogFailure {
  if (error instanceof AcpAuthRequiredError) return "login";
  if (error instanceof AcpProcessExitedError) return "exited";
  if (error instanceof AcpInitializeTimeoutError || error instanceof AcpTimeoutError) return "timeout";
  if (error instanceof AcpSpawnError) return "spawn";
  return "discovery";
}

async function releaseSession(client: AcpClient, sessionID: string): Promise<void> {
  const capabilities = client.agentCapabilities?.sessionCapabilities;
  try {
    if (capabilities?.delete != null) {
      await client.deleteSession(sessionID);
      return;
    }
    if (capabilities?.close != null) await client.closeSession(sessionID);
  } catch (error) {
    logWarn("acp", `could not clean up discovery session ${sessionID}: ${message(error)}`);
  }
}

function withSignal(turn: TurnContext, signal: AbortSignal): TurnContext {
  return {
    sessionID: turn.sessionID,
    agentName: turn.agentName,
    cwd: turn.cwd,
    signal: AbortSignal.any([turn.signal, signal]),
  };
}

function withinDirectory(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
