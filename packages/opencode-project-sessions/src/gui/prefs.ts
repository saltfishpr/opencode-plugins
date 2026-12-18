import { isRecord, splitGroupKey } from "./model";

export type PersistedScope = "all" | "current";

export type NavigationPrefs = {
  /** Explicit expand state per project key; a missing key falls back to "expanded when current". */
  readonly expanded: Readonly<Record<string, boolean>>;
  /** Rows shown per project key before "Show more". */
  readonly limits: Readonly<Record<string, number>>;
  /** First visible row key per scroll scope (`all` or a project key), restored on open. */
  readonly anchors: Readonly<Record<string, string>>;
  readonly scope: PersistedScope;
};

export type NavigationDraft = {
  expanded: Record<string, boolean>;
  limits: Record<string, number>;
  anchors: Record<string, string>;
  scope: PersistedScope;
};

export type Prefs = {
  navigation(): NavigationPrefs;
  updateNavigation(update: (draft: NavigationDraft) => void): void;
  /** Valid project keys hidden from the "All" and "Current" scopes. */
  hidden(): Readonly<Record<string, true>>;
  setHidden(key: string, hidden: boolean): void;
  /** Drops every preference kept for a project that no longer exists. */
  forgetProject(key: string): void;
  /** Changes with every write to either store. */
  version(): string;
};

export const DEFAULT_LIMIT = 8;

const EMPTY_NAVIGATION: NavigationPrefs = { expanded: {}, limits: {}, anchors: {}, scope: "all" };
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
const isString = (item: unknown): item is string => typeof item === "string" && item !== "";
const isTrue = (item: unknown): item is true => item === true;
const isGroupKey = (key: string): boolean => splitGroupKey(key) !== undefined;

function normalizeNavigation(raw: unknown): NavigationDraft {
  const value = isRecord(raw) ? raw : {};
  return {
    expanded: pick(value.expanded, isBoolean),
    limits: pick(value.limits, isLimit),
    anchors: pick(value.anchors, isString),
    scope: value.scope === "current" ? "current" : "all",
  };
}

export function createPrefs(Store: StoreService): Prefs {
  const navigationStore = Store.Value<unknown>("navigation", EMPTY_NAVIGATION);
  const hiddenStore = Store.Value<unknown>("removedProjects", {});

  let navigationCache: { version: number; value: NavigationDraft } | undefined;
  let hiddenCache: { version: number; value: Record<string, true> } | undefined;

  function navigation(): NavigationDraft {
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

  function updateNavigation(update: (draft: NavigationDraft) => void): void {
    const current = navigation();
    const draft: NavigationDraft = {
      expanded: { ...current.expanded },
      limits: { ...current.limits },
      anchors: { ...current.anchors },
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
    forgetProject(key) {
      setHidden(key, false);
      updateNavigation((draft) => {
        delete draft.expanded[key];
        delete draft.limits[key];
        delete draft.anchors[key];
      });
    },
    version: () => `${navigationStore.Version()}:${hiddenStore.Version()}`,
  };
}
