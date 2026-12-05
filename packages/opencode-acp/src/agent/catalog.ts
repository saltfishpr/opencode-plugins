import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import {
  AcpAuthRequiredError,
  AcpInitializeTimeoutError,
  AcpProcessExitedError,
  AcpSpawnError,
  AcpTimeoutError,
  type AcpClient,
  type ConfigOption,
  type SessionSnapshot,
} from "../acp/index.js";
import type { AgentConfig } from "../config.js";

export type CatalogFailure = "login" | "exited" | "timeout" | "spawn" | "discovery" | "noModels";

export interface CatalogThought {
  readonly value: string;
  readonly name: string;
}

export interface CatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly thoughts: readonly CatalogThought[];
}

export interface CatalogMode {
  readonly value: string;
  readonly name: string;
}

export interface Catalog {
  readonly models: readonly CatalogModel[];
  readonly supportsImageInput?: boolean;
  readonly defaultModel?: string;
  readonly modes: readonly CatalogMode[];
  readonly defaultMode?: string;
}

export class CatalogError extends Error {
  constructor(
    readonly reason: CatalogFailure,
    message: string,
  ) {
    super(message);
    this.name = "CatalogError";
  }
}

/** Resolve against the agent's PATH without running the executable. */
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

/** Finds a select option by semantic category, falling back to its ID. */
export function selectConfigOption(
  options: readonly ConfigOption[],
  category: string,
): Extract<ConfigOption, { type: "select" }> | undefined {
  const byCategory = options.find((option) => option.type === "select" && option.category === category);
  if (byCategory?.type === "select") return byCategory;

  const byId = options.find((option) => option.type === "select" && option.id === category);
  return byId?.type === "select" ? byId : undefined;
}

function modesOf(snapshot: SessionSnapshot): { modes: CatalogMode[]; defaultMode?: string } {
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
 * Reads the complete catalog by opening a temporary session in `cwd`. The
 * stable protocol has no catalog endpoint, and thinking levels only appear
 * after the model is selected, so every model is probed before returning.
 */
export async function discoverCatalog(client: AcpClient, cwd: string): Promise<Catalog> {
  const session = await client.newSession({ cwd });
  try {
    const initial = session.getSnapshot();
    const modeInfo = modesOf(initial);
    const modelOption = selectConfigOption(initial.configOptions, "model");
    if (modelOption === undefined || modelOption.options.length === 0) {
      throw new CatalogError("noModels", "The agent reported no models.");
    }

    const defaultModel = modelOption.currentValue;
    const models: CatalogModel[] = [];
    for (const value of modelOption.options) {
      await session.setConfigOption(modelOption.id, value.value);
      const snapshot = session.getSnapshot();
      const thought = selectConfigOption(snapshot.configOptions, "thought_level");
      models.push({
        id: value.value,
        name: value.name,
        ...(value.description === null ? {} : { description: value.description }),
        thoughts: thought === undefined ? [] : thought.options.map(({ value: id, name }) => ({ value: id, name })),
      });
    }

    return {
      models,
      defaultModel,
      supportsImageInput: client.agentCapabilities?.promptCapabilities?.image === true,
      ...modeInfo,
    };
  } finally {
    await releaseSession(client, session.sessionId);
  }
}

export function catalogFailureOf(error: unknown): CatalogFailure {
  if (error instanceof CatalogError) return error.reason;
  if (error instanceof AcpAuthRequiredError) return "login";
  if (error instanceof AcpProcessExitedError) return "exited";
  if (error instanceof AcpInitializeTimeoutError || error instanceof AcpTimeoutError) return "timeout";
  if (error instanceof AcpSpawnError) return "spawn";
  return "discovery";
}

export async function releaseSession(client: AcpClient, sessionID: string): Promise<void> {
  const capabilities = client.agentCapabilities?.sessionCapabilities;
  try {
    if (capabilities?.delete != null) {
      await client.deleteSession(sessionID);
      return;
    }
    if (capabilities?.close != null) await client.closeSession(sessionID);
  } catch {
    // The discovery session is disposable; a failed cleanup must not hide the catalog.
  }
}
