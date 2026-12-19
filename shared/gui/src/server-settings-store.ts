import type { ServerSelection } from "./server-selection";
import { isServerReady } from "./server-status";

export interface ServerSettingsLoadContext {
  readonly serverKey: string;
  isCancelled(): boolean;
}

export type ServerSettingsLoadResult<TSettings, TError> =
  { readonly ok: true; readonly settings: TSettings } | { readonly ok: false; readonly error: TError };

export interface ServerSettingsMutationContext<TSettings> {
  readonly serverKey: string;
  apply(settings: TSettings): void;
  reload(): Promise<boolean>;
}

export interface ServerSettingsMutationOptions {
  readonly tag?: string;
}

export type ServerSettingsMutationResult<TResult> =
  | { readonly ok: true; readonly value: TResult }
  | { readonly ok: false; readonly reason: "unavailable" | "busy" | "disposed" };

export type ServerSettingsSnapshot<TSettings, TError> =
  | {
      readonly status: "unavailable";
      readonly reason: "no-servers" | "incompatible" | "offline";
      readonly serverKey: string | undefined;
      readonly server: ServerInfo | undefined;
      readonly health: ServerHealth | null;
    }
  | {
      readonly status: "loading";
      readonly serverKey: string;
      readonly server: ServerInfo;
      readonly health: ServerHealth | null;
    }
  | {
      readonly status: "error";
      readonly serverKey: string;
      readonly server: ServerInfo;
      readonly health: ServerHealth | null;
      readonly error: TError;
    }
  | {
      readonly status: "ready";
      readonly serverKey: string;
      readonly server: ServerInfo;
      readonly health: ServerHealth | null;
      readonly settings: TSettings;
      readonly settingsVersion: number;
      readonly reloading: boolean;
      readonly reloadError: TError | undefined;
      readonly mutating: boolean;
      readonly mutationTag: string | undefined;
    };

export interface ServerSettingsStoreOptions<TSettings, TError> {
  readonly selection: ServerSelection;
  load(ctx: ServerSettingsLoadContext): Promise<ServerSettingsLoadResult<TSettings, TError>>;
  onSettings?(serverKey: string, settings: TSettings): void;
}

export interface ServerSettingsStore<TSettings, TError> {
  readonly selection: ServerSelection;
  readonly changed: Signal<[]>;
  version(): number;
  snapshot(serverKey?: string): ServerSettingsSnapshot<TSettings, TError>;
  ensureLoaded(): void;
  reload(serverKey?: string): Promise<boolean>;
  mutate<TResult>(
    serverKey: string,
    run: (ctx: ServerSettingsMutationContext<TSettings>) => Promise<TResult>,
    options?: ServerSettingsMutationOptions,
  ): Promise<ServerSettingsMutationResult<TResult>>;
  notify(): void;
}

type ReadKind = "initial" | "reload" | "mutation-reload";

interface ServerSlot<TSettings, TError> {
  readonly serverKey: string;
  hasSettings: boolean;
  settings: TSettings | undefined;
  settingsVersion: number;
  hasLoadError: boolean;
  loadError: TError | undefined;
  hasReloadError: boolean;
  reloadError: TError | undefined;
  readSeq: number;
  inFlightReadKind: ReadKind | undefined;
  mutating: boolean;
  mutationTag: string | undefined;
}

/**
 * Manages isolated per-server settings loading, caching, explicit reload, and serialized mutation locks.
 * Cleanup is bound automatically to `ctx.Disposing`.
 */
export function createServerSettingsStore<TSettings, TError>(
  ctx: WindowContext,
  options: ServerSettingsStoreOptions<TSettings, TError>,
): ServerSettingsStore<TSettings, TError> {
  const { selection } = options;
  const changed = ctx.CreateSignal<[]>();
  const slots = new Map<string, ServerSlot<TSettings, TError>>();

  let disposed = false;
  let settingsVersionCounter = 0;
  let deferredLoad: TaskHandle | undefined;
  let deferredServerKey: string | undefined;
  let notifyDepth = 0;
  let pendingNotify = false;
  let lastSelectedKey = selection.selectedKey();

  function isAlive(): boolean {
    return !disposed && !task.signal.aborted;
  }

  function isSelectedReady(serverKey: string): boolean {
    return selection.selectedKey() === serverKey && selection.isReady(serverKey);
  }

  function fireChanged(): void {
    if (!isAlive()) return;
    if (notifyDepth > 0) {
      pendingNotify = true;
      return;
    }
    changed.Fire();
  }

  function getOrCreateSlot(serverKey: string): ServerSlot<TSettings, TError> {
    let slot = slots.get(serverKey);
    if (slot === undefined) {
      slot = {
        serverKey,
        hasSettings: false,
        settings: undefined,
        settingsVersion: 0,
        hasLoadError: false,
        loadError: undefined,
        hasReloadError: false,
        reloadError: undefined,
        readSeq: 0,
        inFlightReadKind: undefined,
        mutating: false,
        mutationTag: undefined,
      };
      slots.set(serverKey, slot);
    }
    return slot;
  }

  function cancelDeferredLoad(): void {
    deferredLoad?.cancel();
    deferredLoad = undefined;
    deferredServerKey = undefined;
  }

  function cancelInFlightRead(slot: ServerSlot<TSettings, TError>, includeMutationReload: boolean): void {
    if (slot.inFlightReadKind === undefined) return;
    if (slot.inFlightReadKind === "mutation-reload" && !includeMutationReload) return;
    slot.readSeq += 1;
    slot.inFlightReadKind = undefined;
  }

  function evictSlot(slot: ServerSlot<TSettings, TError>): void {
    slot.readSeq += 1;
    slot.inFlightReadKind = undefined;
    slot.mutating = false;
    slot.mutationTag = undefined;
    slots.delete(slot.serverKey);
  }

  function commitSettings(slot: ServerSlot<TSettings, TError>, settings: TSettings, emitChange: boolean): void {
    slot.hasSettings = true;
    slot.settings = settings;
    slot.settingsVersion = ++settingsVersionCounter;
    slot.hasLoadError = false;
    slot.loadError = undefined;
    slot.hasReloadError = false;
    slot.reloadError = undefined;
    if (emitChange) {
      pendingNotify = true;
    }
    notifyDepth += 1;
    try {
      options.onSettings?.(slot.serverKey, settings);
    } finally {
      notifyDepth -= 1;
      if (notifyDepth === 0 && pendingNotify) {
        pendingNotify = false;
        if (isAlive()) changed.Fire();
      }
    }
  }

  async function performRead(slot: ServerSlot<TSettings, TError>, kind: ReadKind): Promise<boolean> {
    if (!isAlive() || slots.get(slot.serverKey) !== slot) return false;
    if (!selection.isReady(slot.serverKey)) return false;

    if (kind !== "mutation-reload" && slot.mutating) {
      return false;
    }

    if (kind === "initial") {
      if (slot.hasSettings || slot.hasLoadError || slot.inFlightReadKind !== undefined) return false;
    } else if (kind === "reload") {
      if (slot.inFlightReadKind === "reload" || slot.inFlightReadKind === "mutation-reload") return false;
      cancelInFlightRead(slot, false);
      if (!slot.hasSettings) {
        slot.hasLoadError = false;
        slot.loadError = undefined;
      }
    } else {
      if (slot.inFlightReadKind === "mutation-reload") return false;
      cancelInFlightRead(slot, false);
    }

    const seq = ++slot.readSeq;
    slot.inFlightReadKind = kind;

    if (deferredServerKey === slot.serverKey) {
      cancelDeferredLoad();
    }

    const isCancelled = () =>
      !isAlive() || slots.get(slot.serverKey) !== slot || slot.readSeq !== seq || !selection.isReady(slot.serverKey);

    if ((kind === "reload" || kind === "mutation-reload") && isSelectedReady(slot.serverKey)) {
      fireChanged();
    }

    let result: ServerSettingsLoadResult<TSettings, TError>;
    try {
      result = await options.load({ serverKey: slot.serverKey, isCancelled });
    } catch (error) {
      if (isCancelled()) return false;
      slot.inFlightReadKind = undefined;
      if (isSelectedReady(slot.serverKey)) fireChanged();
      throw error;
    }

    if (isCancelled()) {
      return false;
    }

    slot.inFlightReadKind = undefined;

    if (result.ok) {
      commitSettings(slot, result.settings, isSelectedReady(slot.serverKey));
      return true;
    }

    if (slot.hasSettings) {
      slot.hasReloadError = true;
      slot.reloadError = result.error;
    } else {
      slot.hasLoadError = true;
      slot.loadError = result.error;
    }
    if (isSelectedReady(slot.serverKey)) {
      fireChanged();
    }
    return false;
  }

  function syncSelection(): void {
    if (!isAlive()) return;
    const listed = new Set(selection.keys());
    for (const [key, slot] of slots) {
      if (!listed.has(key)) {
        evictSlot(slot);
      }
    }

    const nextKey = selection.selectedKey();
    const nextReady = nextKey !== undefined && selection.isReady(nextKey);

    if (deferredServerKey !== undefined && (deferredServerKey !== nextKey || !nextReady)) {
      cancelDeferredLoad();
    }

    // Switching away cancels non-mutation-reload reads so returning to the server won't stay stuck loading.
    if (lastSelectedKey !== undefined && lastSelectedKey !== nextKey) {
      const prevSlot = slots.get(lastSelectedKey);
      if (prevSlot !== undefined) {
        cancelInFlightRead(prevSlot, false);
      }
    }

    for (const [key, slot] of slots) {
      if (slot.inFlightReadKind !== undefined && !selection.isReady(key)) {
        cancelInFlightRead(slot, true);
      }
    }

    lastSelectedKey = nextKey;
    fireChanged();
  }

  function snapshot(serverKey?: string): ServerSettingsSnapshot<TSettings, TError> {
    const servers = selection.list();
    const targetKey = serverKey ?? selection.selectedKey();
    const server = targetKey === undefined ? undefined : servers.find((s) => s.key === targetKey);
    const health = targetKey === undefined ? null : selection.health(targetKey);
    if (targetKey === undefined || server === undefined || !isServerReady(server, health)) {
      let reason: "no-servers" | "incompatible" | "offline";
      if (servers.length === 0) reason = "no-servers";
      else if (server !== undefined && (server.state === "incompatible" || health?.incompatible === true))
        reason = "incompatible";
      else reason = "offline";
      return {
        status: "unavailable",
        reason,
        serverKey: targetKey,
        server,
        health,
      };
    }

    const slot = slots.get(targetKey);
    if (slot !== undefined && slot.hasSettings) {
      return {
        status: "ready",
        serverKey: targetKey,
        server,
        health,
        settings: slot.settings as TSettings,
        settingsVersion: slot.settingsVersion,
        reloading: slot.inFlightReadKind !== undefined,
        reloadError: slot.hasReloadError ? slot.reloadError : undefined,
        mutating: slot.mutating,
        mutationTag: slot.mutationTag,
      };
    }

    if (slot !== undefined && slot.hasLoadError) {
      return {
        status: "error",
        serverKey: targetKey,
        server,
        health,
        error: slot.loadError as TError,
      };
    }

    return {
      status: "loading",
      serverKey: targetKey,
      server,
      health,
    };
  }

  function ensureLoaded(): void {
    if (!isAlive()) return;
    const key = selection.selectedKey();
    if (key === undefined || !selection.isReady(key)) {
      cancelDeferredLoad();
      return;
    }

    const slot = getOrCreateSlot(key);
    if (slot.hasSettings || slot.hasLoadError || slot.inFlightReadKind !== undefined || slot.mutating) {
      if (deferredServerKey === key) cancelDeferredLoad();
      return;
    }

    if (deferredServerKey === key && deferredLoad !== undefined) return;
    cancelDeferredLoad();
    deferredServerKey = key;
    deferredLoad = task.defer(() => {
      if (deferredServerKey !== key) return;
      deferredLoad = undefined;
      deferredServerKey = undefined;
      if (!isAlive() || !isSelectedReady(key)) return;
      const currentSlot = slots.get(key);
      if (
        currentSlot === undefined ||
        currentSlot.hasSettings ||
        currentSlot.hasLoadError ||
        currentSlot.inFlightReadKind !== undefined ||
        currentSlot.mutating
      ) {
        return;
      }
      void performRead(currentSlot, "initial");
    });
  }

  function reload(serverKey?: string): Promise<boolean> {
    if (!isAlive()) return Promise.resolve(false);
    const targetKey = serverKey ?? selection.selectedKey();
    if (targetKey === undefined || !selection.isReady(targetKey)) return Promise.resolve(false);
    const slot = getOrCreateSlot(targetKey);
    if (slot.mutating) return Promise.resolve(false);
    return performRead(slot, "reload");
  }

  async function mutate<TResult>(
    serverKey: string,
    run: (ctx: ServerSettingsMutationContext<TSettings>) => Promise<TResult>,
    mutateOptions?: ServerSettingsMutationOptions,
  ): Promise<ServerSettingsMutationResult<TResult>> {
    if (!isAlive()) {
      return { ok: false, reason: "disposed" };
    }
    if (!selection.isReady(serverKey)) {
      return { ok: false, reason: "unavailable" };
    }

    const slot = getOrCreateSlot(serverKey);
    if (slot.mutating) {
      return { ok: false, reason: "busy" };
    }

    slot.mutating = true;
    slot.mutationTag = mutateOptions?.tag;
    slot.readSeq += 1;
    slot.inFlightReadKind = undefined;
    if (deferredServerKey === serverKey) {
      cancelDeferredLoad();
    }

    if (isSelectedReady(serverKey)) {
      fireChanged();
    }

    let active = true;
    let pendingReload: Promise<boolean> | undefined;
    let reloadSettled = false;

    const isLockValid = () => active && isAlive() && slots.get(serverKey) === slot;

    const mutationCtx: ServerSettingsMutationContext<TSettings> = {
      serverKey,
      apply(settings: TSettings) {
        if (!isLockValid()) return;
        commitSettings(slot, settings, isSelectedReady(serverKey));
      },
      reload(): Promise<boolean> {
        if (!isLockValid() || !selection.isReady(serverKey)) {
          return Promise.resolve(false);
        }
        if (pendingReload !== undefined) {
          return pendingReload;
        }
        reloadSettled = false;
        const promise = performRead(slot, "mutation-reload").finally(() => {
          reloadSettled = true;
          if (pendingReload === promise) {
            pendingReload = undefined;
          }
        });
        pendingReload = promise;
        return promise;
      },
    };

    try {
      const value = await run(mutationCtx);
      if (pendingReload !== undefined && !reloadSettled) {
        await pendingReload;
      }
      return { ok: true, value };
    } catch (error) {
      if (pendingReload !== undefined && !reloadSettled) {
        try {
          await pendingReload;
        } catch {
          // Preserve the error raised by `run`.
        }
      }
      throw error;
    } finally {
      active = false;
      slot.mutating = false;
      slot.mutationTag = undefined;
      if (isAlive() && slots.get(serverKey) === slot && isSelectedReady(serverKey)) {
        fireChanged();
      }
    }
  }

  const selectionConn = selection.changed.Connect(syncSelection);
  ctx.Disposing.Connect(() => {
    disposed = true;
    selectionConn.Disconnect();
    cancelDeferredLoad();
    for (const slot of slots.values()) {
      evictSlot(slot);
    }
  });

  return {
    selection,
    changed,
    version: () => changed.Version(),
    snapshot,
    ensureLoaded,
    reload,
    mutate,
    notify: fireChanged,
  };
}
