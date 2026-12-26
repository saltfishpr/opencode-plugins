import { isRecord, splitGroupKey } from "./model";

export type PersistedScope = "all" | "current";

export type NavigationPrefs = {
  /** Explicit expand state per project key; a missing key falls back to "expanded when current". */
  expanded: Record<string, boolean>;
  /** Rows shown per project key before "Show more". */
  limits: Record<string, number>;
  scope: PersistedScope;
};

export type Prefs = {
  navigation(): Readonly<NavigationPrefs>;
  updateNavigation(update: (draft: NavigationPrefs) => void): void;
  /** Valid project keys hidden from the "All" and "Current" scopes. */
  hidden(): Readonly<Record<string, true>>;
  setHidden(key: string, hidden: boolean): void;
  /** Fires when the hidden project set changes in this or another window. */
  onHiddenChanged(cb: () => void): Connection;
  /** Drops every preference kept for a project that no longer exists. */
  forgetProject(key: string): void;
  /** Changes with every write to either store. */
  version(): string;
};

export const DEFAULT_LIMIT = 8;

const EMPTY_NAVIGATION: NavigationPrefs = { expanded: {}, limits: {}, scope: "all" };
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function pick<T>(
  value: unknown,
  accept: (item: unknown) => item is T,
  acceptKey?: (key: string) => boolean,
): Record<string, T> {
  const result: Record<string, T> = {};
  if (!isRecord(value)) return result;
  for (const [key, item] of Object.entries(value)) {
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    if (acceptKey && !acceptKey(key)) continue;
    if (accept(item)) result[key] = item;
  }
  return result;
}

const isBoolean = (item: unknown): item is boolean => typeof item === "boolean";
const isLimit = (item: unknown): item is number => typeof item === "number" && Number.isInteger(item) && item > 0;
const isTrue = (item: unknown): item is true => item === true;
const isGroupKey = (key: string): boolean => splitGroupKey(key) !== undefined;

function normalizeNavigation(raw: unknown): NavigationPrefs {
  const value = isRecord(raw) ? raw : {};
  return {
    expanded: pick(value.expanded, isBoolean),
    limits: pick(value.limits, isLimit),
    scope: value.scope === "current" ? "current" : "all",
  };
}

export function createPrefs(Store: StoreService): Prefs {
  const navigationStore = Store.Value<unknown>("navigation", EMPTY_NAVIGATION);
  // Keep the persisted store name "removedProjects" for compatibility with existing local state.
  const hiddenStore = Store.Value<unknown>("removedProjects", {});

  let navigationCache: { version: number; value: NavigationPrefs } | undefined;
  let hiddenCache: { version: number; value: Record<string, true> } | undefined;

  function navigation(): NavigationPrefs {
    const version = navigationStore.Version();
    if (navigationCache?.version !== version) {
      navigationCache = { version, value: normalizeNavigation(navigationStore.Get()) };
    }
    return navigationCache.value;
  }

  function hidden(): Record<string, true> {
    const version = hiddenStore.Version();
    if (hiddenCache?.version !== version) {
      hiddenCache = { version, value: pick(hiddenStore.Get(), isTrue, isGroupKey) };
    }
    return hiddenCache.value;
  }

  function updateNavigation(update: (draft: NavigationPrefs) => void): void {
    const current = navigation();
    const draft: NavigationPrefs = {
      expanded: { ...current.expanded },
      limits: { ...current.limits },
      scope: current.scope,
    };
    update(draft);
    navigationStore.Set(draft);
  }

  function setHidden(key: string, value: boolean): void {
    const current = hidden();
    if (Boolean(current[key]) === value) return;
    const next: Record<string, true> = { ...current };
    if (value) next[key] = true;
    else delete next[key];
    hiddenStore.Set(next);
  }

  return {
    navigation,
    updateNavigation,
    hidden,
    setHidden,
    onHiddenChanged: (cb) => hiddenStore.Changed.Connect(() => cb()),
    forgetProject(key) {
      setHidden(key, false);
      const current = navigation();
      if (!(key in current.expanded) && !(key in current.limits)) return;
      updateNavigation((draft) => {
        delete draft.expanded[key];
        delete draft.limits[key];
      });
    },
    version: () => `${navigationStore.Version()}:${hiddenStore.Version()}`,
  };
}
