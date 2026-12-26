import type { Plugin } from "@opencode/plugin";

import { loadPstackCatalog, type PstackCatalog } from "./catalog.js";
import {
  applyBudgetToRoles,
  computeDefaultRoles,
  DEFAULT_BUDGET,
  findUnavailableModels,
  mergeRoleOverrides,
  parseOptionsOverride,
  parseStoredSettings,
  rolesEqual,
  SETTINGS_KEY,
  validateRolesAgainstModels,
  type AvailableModel,
  type Budget,
  type RoleConfig,
  type StoredSettings,
} from "./config.js";
import { logError, logWarn } from "./log.js";
import type { MutationResult, SettingsView } from "./rpc.js";

export interface EffectiveConfig {
  readonly revision: number;
  readonly budget: Budget;
  readonly roles: RoleConfig;
  readonly defaults: RoleConfig;
  readonly availableModels: readonly AvailableModel[];
  readonly unavailableModels: readonly string[];
  readonly modelListFailed?: boolean;
}

export interface ConfigChangeEvent {
  readonly revision: number;
  readonly budget: Budget;
  readonly roles?: RoleConfig;
}

/** Shared server-wide settings state, write serialization, and model resolution across all locations. */
export class PstackServer {
  private readonly catalog: PstackCatalog = loadPstackCatalog();
  private storedLoaded = false;
  private stored?: StoredSettings;
  private queue: Promise<void> = Promise.resolve();
  private readonly locations = new Set<Plugin.Context>();
  private readonly configListeners = new Set<(event: ConfigChangeEvent) => void>();

  getCatalog(): PstackCatalog {
    return this.catalog;
  }

  async acquire(ctx: Plugin.Context): Promise<void> {
    await this.enqueue(async () => {
      if (this.locations.size === 0) {
        try {
          await this.loadStored(ctx);
        } catch (error) {
          // Keep RPC registered so the settings page can report and retry a failed storage read.
          logError("could not read pstack settings", error);
        }
      }
      this.locations.add(ctx);
    });
  }

  async release(ctx: Plugin.Context): Promise<void> {
    await this.enqueue(async () => {
      this.locations.delete(ctx);
      if (this.locations.size !== 0) return;
      this.stored = undefined;
      this.storedLoaded = false;
    });
  }

  onConfigChanged(listener: (event: ConfigChangeEvent) => void): () => void {
    this.configListeners.add(listener);
    return () => {
      this.configListeners.delete(listener);
    };
  }

  async listAvailableModels(ctx: Plugin.Context): Promise<AvailableModel[]> {
    const result = await this.queryAvailableModels(ctx);
    return result.models;
  }

  private async queryAvailableModels(ctx: Plugin.Context): Promise<{ models: AvailableModel[]; failed: boolean }> {
    try {
      const response = await ctx.model.list();
      const models = response.data
        .filter((model) => model.enabled && (model.type === undefined || model.type === "chat"))
        .map((model) => ({
          providerID: model.providerID,
          modelID: model.id,
          name: model.name,
          ...(model.family !== undefined ? { family: model.family } : {}),
          variants: model.variants.map((variant) => variant.id),
        }))
        .sort((a, b) => {
          const providerDiff = a.providerID.localeCompare(b.providerID);
          if (providerDiff !== 0) return providerDiff;
          return a.name.localeCompare(b.name);
        });
      return { models, failed: false };
    } catch (error) {
      logWarn(`could not list available models: ${error instanceof Error ? error.message : String(error)}`);
      return { models: [], failed: true };
    }
  }

  async resolveEffectiveConfig(ctx: Plugin.Context): Promise<EffectiveConfig> {
    const [stored, modelResult] = await Promise.all([this.ensureStored(ctx), this.queryAvailableModels(ctx)]);
    const effective = this.computeEffective(ctx, stored, modelResult.models);
    return modelResult.failed ? { ...effective, modelListFailed: true } : effective;
  }

  async getSettingsView(ctx: Plugin.Context): Promise<SettingsView> {
    const effective = await this.resolveEffectiveConfig(ctx);
    return {
      revision: effective.revision,
      upstreamVersion: this.catalog.upstreamVersion,
      skillCount: this.catalog.skills.length,
      workflowCommandCount: this.catalog.workflowSkills.length,
      budget: effective.budget,
      roles: effective.roles,
      defaults: effective.defaults,
      availableModels: effective.availableModels,
      unavailableModels: effective.unavailableModels,
    };
  }

  updateSettings(ctx: Plugin.Context, revision: number, budget: Budget, roles: RoleConfig): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const currentStored = await this.loadStored(ctx);
        const currentRevision = currentStored?.revision ?? 0;
        if (revision !== currentRevision) return { status: "conflict" };

        const availableModels = await this.listAvailableModels(ctx);
        const validation = validateRolesAgainstModels(roles, availableModels);
        if (!validation.valid) {
          return { status: "invalid", message: validation.message };
        }

        const effective = this.computeEffective(ctx, currentStored, availableModels);
        if (
          currentStored !== undefined &&
          currentStored.roles !== undefined &&
          effective.budget === budget &&
          rolesEqual(effective.roles, roles)
        ) {
          return { status: "ok" };
        }

        const next: StoredSettings = {
          revision: revision + 1,
          budget,
          roles,
        };
        await ctx.storage.set(SETTINGS_KEY, next);
        this.stored = next;
        this.storedLoaded = true;
        this.notifyConfigChanged({ revision: next.revision, budget: next.budget, roles: next.roles });
        return { status: "ok" };
      } catch (error) {
        logError("could not save pstack settings", error);
        return { status: "saveFailed" };
      }
    });
  }

  applyBudget(ctx: Plugin.Context, revision: number, budget: Budget): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const currentStored = await this.loadStored(ctx);
        const currentRevision = currentStored?.revision ?? 0;
        if (revision !== currentRevision) return { status: "conflict" };

        const availableModels = await this.listAvailableModels(ctx);
        const options = parseOptionsOverride(ctx.options);
        const effective = this.computeEffective(ctx, currentStored, availableModels);

        const hasExplicitRoles = currentStored?.roles !== undefined || options.roles !== undefined;
        const nextRoles = hasExplicitRoles ? applyBudgetToRoles(effective.roles, availableModels, budget) : undefined;

        const next: StoredSettings = {
          revision: revision + 1,
          budget,
          ...(nextRoles !== undefined ? { roles: nextRoles } : {}),
        };
        await ctx.storage.set(SETTINGS_KEY, next);
        this.stored = next;
        this.storedLoaded = true;
        this.notifyConfigChanged({ revision: next.revision, budget: next.budget, roles: next.roles });
        return { status: "ok" };
      } catch (error) {
        logError("could not apply pstack budget", error);
        return { status: "saveFailed" };
      }
    });
  }

  resetSettings(ctx: Plugin.Context, revision: number): Promise<MutationResult> {
    return this.enqueue(async () => {
      try {
        const currentStored = await this.loadStored(ctx);
        const currentRevision = currentStored?.revision ?? 0;
        if (revision !== currentRevision) return { status: "conflict" };

        const next: StoredSettings = {
          revision: revision + 1,
          budget: DEFAULT_BUDGET,
        };
        await ctx.storage.set(SETTINGS_KEY, next);
        this.stored = next;
        this.storedLoaded = true;
        this.notifyConfigChanged({ revision: next.revision, budget: next.budget });
        return { status: "ok" };
      } catch (error) {
        logError("could not reset pstack settings", error);
        return { status: "saveFailed" };
      }
    });
  }

  private computeEffective(
    ctx: Plugin.Context,
    stored: StoredSettings | undefined,
    availableModels: readonly AvailableModel[],
  ): EffectiveConfig {
    const options = parseOptionsOverride(ctx.options);
    const budget = stored?.budget ?? options.budget ?? DEFAULT_BUDGET;
    const defaults = computeDefaultRoles(availableModels, budget);
    const roles =
      stored?.roles !== undefined
        ? stored.roles
        : stored !== undefined
          ? defaults
          : mergeRoleOverrides(defaults, options.roles);
    const unavailableModels = findUnavailableModels(roles, availableModels);

    return {
      revision: stored?.revision ?? 0,
      budget,
      roles,
      defaults,
      availableModels,
      unavailableModels,
    };
  }

  private async ensureStored(ctx: Plugin.Context): Promise<StoredSettings | undefined> {
    if (this.storedLoaded) return this.stored;
    return this.enqueue(() => this.loadStored(ctx));
  }

  private async loadStored(ctx: Plugin.Context): Promise<StoredSettings | undefined> {
    if (!this.storedLoaded) {
      const raw = await ctx.storage.get(SETTINGS_KEY);
      this.stored = raw === undefined ? undefined : parseStoredSettings(raw);
      this.storedLoaded = true;
    }
    return this.stored;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private notifyConfigChanged(event: ConfigChangeEvent): void {
    for (const listener of this.configListeners) {
      try {
        listener(event);
      } catch (error) {
        logWarn(`config change listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
