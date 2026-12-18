import type { Actions } from "./actions";
import {
  directoryName,
  entryKey,
  groupKey,
  groupSessions,
  isRecord,
  pathKey,
  projectForLocation,
  sessionActivityTime,
  splitGroupKey,
  type Entry,
  type ProjectGroup,
} from "./model";
import { DEFAULT_LIMIT, type Prefs } from "./prefs";
import { resolveCurrentSession, type CurrentSession, type SessionStore } from "./session-store";

export type Scope = "all" | "current" | "hidden";

export type Row =
  | { readonly kind: "project"; readonly key: string; readonly group: ProjectGroup; readonly expanded: boolean }
  | {
      readonly kind: "session";
      readonly key: string;
      readonly entry: Entry;
      readonly group: ProjectGroup;
      readonly current: boolean;
    }
  | { readonly kind: "more"; readonly key: string; readonly group: ProjectGroup; readonly remaining: number }
  | { readonly kind: "error"; readonly key: string; readonly message: string };

export type Banner = "backfillFailed" | "unavailable" | "failed";
export type EmptyState = "incomplete" | "noResults" | "empty";

export type Navigator = {
  /** The search field's content; the host keeps it across hot reloads. */
  readonly editor: Editor;
  /** Starts a fresh browse for a newly opened navigator. */
  reset(): void;
  /** Saves the scroll anchors gathered while browsing. */
  persist(): void;
  rows(): readonly Row[];
  /** Changes only when the row keys or their order change. */
  structureVersion(): number;
  activeIndex(): number;
  /** The scope in effect: `current` reads as `all` while no project is current. */
  scope(): Scope;
  hasCurrentProject(): boolean;
  hiddenCount(): number;
  searching(): boolean;
  setScope(scope: Scope): void;
  clearQuery(): void;
  banner(): Banner | undefined;
  /** An action error whose row is not on screen. */
  topError(): string | undefined;
  showSkeleton(): boolean;
  empty(): EmptyState | undefined;
  /** The loading line under the list, while any server still loads. */
  loading(): "loading" | "loadingMore" | undefined;
  retry(): void;
  submit(): void;
  /** Keys the list frame takes, by `UiEvent.keyName`. */
  listKey(key: string): void;
  press(index: number): void;
  freezeOrder(): void;
  visibleRowsChanged(first: number, last: number): void;
  /** Rows the list last reported on screen; `undefined` until its first report. */
  visibleRange(): { readonly first: number; readonly last: number } | undefined;
  /** The user scrolled the list. */
  scrolled(): void;
  saveHotState(): unknown;
  loadHotState(raw: unknown): void;
  /** Disconnects editor listeners and cancels pending deferred updates. */
  dispose(): void;
};

type Derived = {
  readonly key: string;
  readonly rows: Row[];
  readonly allCount: number;
  readonly scope: Scope;
  readonly currentProject?: string;
  readonly searching: boolean;
  readonly topError?: string;
};

const PAGE_ROWS = 10;
const LIMIT_STEP = 8;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isScope(value: unknown): value is Scope {
  return value === "all" || value === "current" || value === "hidden";
}

function isBooleanRecord(value: unknown): value is Record<string, boolean> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "boolean");
}

function copyBooleanRecord(source: Record<string, boolean>): Record<string, boolean> {
  const copy: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key && !FORBIDDEN_KEYS.has(key)) copy[key] = value;
  }
  return copy;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function createNavigator(
  ctx: WindowContext,
  deps: { store: SessionStore; prefs: Prefs; actions: Actions; notify(): void; close(): void },
): Navigator {
  const Sessions = ctx.GetService("Sessions");
  const I18n = ctx.GetService("I18n");
  const { store, prefs, actions } = deps;
  const editor = ctx.CreateEditor("");

  let scope: Scope = prefs.navigation().scope;
  let searchExpanded: Record<string, boolean> = {};
  let activeKey: string | undefined;
  let activeIndex = 0;
  let orderFrozen = false;
  const projectOrder = new Map<string, number>();
  const sessionOrder = new Map<string, number>();
  // `restored`: the opening position (current session or saved anchor) is settled.
  // `browsing`: the user moved, typed or switched scope, so nothing repositions the list on its own.
  let restored = false;
  let browsing = false;
  let lastQuery = "";
  let range: { first: number; last: number } | undefined;
  let anchors: Record<string, string> = {};
  let stateVersion = 0;
  let structure: { keys: string[]; version: number } = { keys: [], version: 0 };
  let groupsCache: { version: number; groups: ProjectGroup[] } | undefined;
  let derived: Derived | undefined;
  let pendingExpand: TaskHandle | undefined;
  let pendingClear: TaskHandle | undefined;

  function changed(): void {
    stateVersion++;
    deps.notify();
  }

  function allGroups(): ProjectGroup[] {
    const version = store.version();
    if (groupsCache?.version !== version) groupsCache = { version, groups: groupSessions(store.snapshots()) };
    return groupsCache.groups;
  }

  function locale(): string {
    return I18n.Locale().tag;
  }

  function scrollKey(view: Derived): string {
    return view.scope === "current" && view.currentProject ? view.currentProject : "all";
  }

  function expandedIn(view: { searching: boolean; currentProject?: string }, key: string): boolean {
    if (view.searching) return searchExpanded[key] ?? true;
    return prefs.navigation().expanded[key] ?? key === view.currentProject;
  }

  function order(groups: ProjectGroup[], currentEntry: string | undefined, currentProject: string | undefined) {
    const sorted = groups
      .map((group) => ({
        ...group,
        entries: [...group.entries].sort((a, b) => sessionActivityTime(b.session) - sessionActivityTime(a.session)),
      }))
      .sort(
        (a, b) =>
          (b.entries[0] ? sessionActivityTime(b.entries[0].session) : 0) -
          (a.entries[0] ? sessionActivityTime(a.entries[0].session) : 0),
      );
    // While frozen, known rows keep their place and new rows go after them, so nothing jumps under the pointer.
    if (!orderFrozen) {
      projectOrder.clear();
      sessionOrder.clear();
    }
    for (const group of sorted) {
      if (!projectOrder.has(group.key)) projectOrder.set(group.key, projectOrder.size);
      for (const entry of group.entries) {
        if (!sessionOrder.has(entry.key)) sessionOrder.set(entry.key, sessionOrder.size);
      }
      group.entries.sort(
        (a, b) =>
          Number(b.key === currentEntry) - Number(a.key === currentEntry) ||
          (sessionOrder.get(a.key) ?? 0) - (sessionOrder.get(b.key) ?? 0),
      );
    }
    return sorted.sort(
      (a, b) =>
        Number(b.key === currentProject) - Number(a.key === currentProject) ||
        (projectOrder.get(a.key) ?? 0) - (projectOrder.get(b.key) ?? 0),
    );
  }

  function compute(key: string, query: string, current: CurrentSession | undefined): Derived {
    const snapshots = store.snapshots();
    const all = allGroups();
    const hidden = prefs.hidden();
    const currentEntry = current ? entryKey(current.server, current.id) : undefined;
    const currentGroup = currentEntry
      ? all.find((group) => group.entries.some((e) => e.key === currentEntry))
      : undefined;
    const currentProject =
      currentGroup?.key ??
      (current
        ? groupKey(
            current.server,
            projectForLocation(current.directory, current.projectID, snapshots.get(current.server)?.projects ?? [])
              ?.canonical ?? current.directory,
          )
        : undefined);
    const effective: Scope = scope === "current" && !currentProject ? "all" : scope;
    const lower = locale();
    const terms = query.trim().toLocaleLowerCase(lower).split(/\s+/).filter(Boolean);
    const searching = terms.length > 0;

    const available = new Map(all.map((group) => [group.key, group]));
    // Hidden projects stay restorable without a server or a cached session.
    for (const hiddenKey of Object.keys(hidden)) {
      if (available.has(hiddenKey)) continue;
      const parts = splitGroupKey(hiddenKey);
      if (!parts) continue;
      const project = snapshots.get(parts.server)?.projects.find((item) => pathKey(item.canonical) === parts.directory);
      const directory = project?.canonical ?? parts.directory;
      available.set(hiddenKey, {
        key: hiddenKey,
        server: parts.server,
        directory,
        name: project?.name || directoryName(directory),
        projectID: project?.id,
        entries: [],
      });
    }

    const groups = order([...available.values()], currentEntry, currentProject).flatMap((group) => {
      if ((hidden[group.key] === true) !== (effective === "hidden")) return [];
      if (effective === "current" && group.key !== currentProject) return [];
      if (!searching) return [group];
      const projectText = `${group.name} ${group.directory}`.toLocaleLowerCase(lower);
      if (!group.entries.length) return terms.every((term) => projectText.includes(term)) ? [group] : [];
      const entries = group.entries.filter((entry) => {
        const text = `${projectText} ${entry.session.title ?? ""} ${entry.session.directory}`.toLocaleLowerCase(lower);
        return terms.every((term) => text.includes(term));
      });
      return entries.length ? [{ ...group, entries }] : [];
    });

    const error = actions.error();
    const limits = prefs.navigation().limits;
    const rows: Row[] = [];
    let errorShown = false;
    for (const group of groups) {
      const expanded = expandedIn({ searching, currentProject }, group.key);
      rows.push({ kind: "project", key: `project:${group.key}`, group, expanded });
      if (!group.entries.length || !expanded) continue;
      const visible = searching ? group.entries : group.entries.slice(0, limits[group.key] ?? DEFAULT_LIMIT);
      for (const entry of visible) {
        rows.push({ kind: "session", key: `session:${entry.key}`, entry, group, current: entry.key === currentEntry });
        if (error?.key === entry.key) {
          rows.push({ kind: "error", key: `error:${entry.key}`, message: error.message });
          errorShown = true;
        }
      }
      const remaining = group.entries.length - visible.length;
      if (remaining > 0) rows.push({ kind: "more", key: `more:${group.key}`, group, remaining });
    }

    if (!store.loading()) orderFrozen = true;
    return {
      key,
      rows,
      allCount: all.length,
      scope: effective,
      currentProject,
      searching,
      topError: error && !errorShown ? error.message : undefined,
    };
  }

  function projectRowOf(rows: readonly Row[], index: number): number {
    for (let i = index; i >= 0; i--) if (rows[i]?.kind === "project") return i;
    return Math.max(index, 0);
  }

  function setActive(rows: readonly Row[], index: number): void {
    const row = rows[index];
    activeIndex = row ? index : 0;
    activeKey = row?.key;
  }

  // Error rows only explain the row above them and take no highlight.
  function move(rows: readonly Row[], from: number, step: number): number {
    for (let index = from + step; index >= 0 && index < rows.length; index += step) {
      if (rows[index]?.kind !== "error") return index;
    }
    return from;
  }

  function nearestSelectable(rows: readonly Row[], target: number, preferredStep: 1 | -1): number {
    if (!rows.length) return 0;
    const clamped = Math.min(Math.max(target, 0), rows.length - 1);
    if (rows[clamped]?.kind !== "error") return clamped;
    const forward = move(rows, clamped, preferredStep);
    if (rows[forward]?.kind !== "error") return forward;
    const backward = move(rows, clamped, -preferredStep);
    return rows[backward]?.kind !== "error" ? backward : 0;
  }

  function reconcileActive(rows: readonly Row[]): void {
    const found = activeKey === undefined ? -1 : rows.findIndex((row) => row.key === activeKey);
    if (found !== -1 && rows[found]?.kind !== "error") {
      activeIndex = found;
      return;
    }
    // A hidden or removed project hands the highlight to the project that took its place.
    if (activeKey?.startsWith("project:")) {
      const next = rows.findIndex((row, index) => row.kind === "project" && index >= activeIndex);
      setActive(rows, next !== -1 ? next : projectRowOf(rows, rows.length - 1));
      return;
    }
    setActive(rows, nearestSelectable(rows, activeIndex, 1));
  }

  // Ports the opening position: the current session first, then the scope's saved anchor.
  function restore(view: Derived, current: CurrentSession | undefined): void {
    if (restored || view.searching || view.scope === "hidden") return;
    const currentEntry = current ? entryKey(current.server, current.id) : undefined;
    const sessionIndex = currentEntry ? view.rows.findIndex((row) => row.key === `session:${currentEntry}`) : -1;
    if (sessionIndex !== -1) {
      setActive(view.rows, sessionIndex);
      restored = true;
      return;
    }
    const group = currentEntry
      ? view.rows.find((row) => row.kind === "project" && row.group.entries.some((entry) => entry.key === currentEntry))
      : undefined;
    if (group?.kind === "project") {
      if (!group.expanded) {
        const groupKeyToExpand = group.group.key;
        pendingExpand ??= task.defer(() => {
          pendingExpand = undefined;
          if (task.signal.aborted || restored || browsing) return;
          prefs.updateNavigation((draft) => {
            draft.expanded[groupKeyToExpand] = true;
          });
          deps.notify();
        });
      }
      return;
    }
    if (current && store.loadingSession(current.server, current.id)) return;
    if (!current && !view.rows.length && store.initialLoading()) return;
    const anchor = anchors[scrollKey(view)] ?? prefs.navigation().anchors[scrollKey(view)];
    const anchorIndex = anchor ? view.rows.findIndex((row) => row.key === anchor) : -1;
    if (anchorIndex !== -1) setActive(view.rows, anchorIndex);
    // The anchor may be in a page that has not loaded yet.
    else if (anchor && (store.loading() || store.failed() || store.backfillFailed())) return;
    restored = true;
  }

  function derive(): Derived {
    const hiddenCount = Object.keys(prefs.hidden()).length;
    if (scope === "hidden" && hiddenCount === 0) {
      scope = "all";
      stateVersion++;
      if (editor.Text() !== "") {
        pendingClear ??= task.defer(() => {
          pendingClear = undefined;
          if (!task.signal.aborted) clearQuery();
        });
      }
    }
    const query = editor.Text();
    const current = resolveCurrentSession(Sessions);
    // Keep arbitrary `query` last so `"|"` inside a search string cannot collide with earlier fields.
    const key = [
      store.version(),
      prefs.version(),
      actions.version(),
      stateVersion,
      current?.server ?? "",
      current?.id ?? "",
      current?.directory ?? "",
      current?.projectID ?? "",
      locale(),
      query,
    ].join("|");
    if (derived?.key !== key) {
      derived = compute(key, query, current);
      const keys = derived.rows.map((row) => row.key);
      if (keys.length !== structure.keys.length || keys.some((rowKey, index) => rowKey !== structure.keys[index])) {
        structure = { keys, version: structure.version + 1 };
      }
    }
    restore(derived, current);
    reconcileActive(derived.rows);
    return derived;
  }

  function beginBrowsing(): void {
    browsing = true;
    restored = true;
    orderFrozen = true;
    pendingExpand?.cancel();
    pendingExpand = undefined;
  }

  function onQueryChanged(): void {
    const query = editor.Text();
    if (query === lastQuery) return;
    lastQuery = query;
    beginBrowsing();
    searchExpanded = {};
    const view = derive();
    const searching = query.trim() !== "";
    const anchorScope = scrollKey(view);
    activeKey =
      searching || view.scope === "hidden"
        ? undefined
        : (anchors[anchorScope] ?? prefs.navigation().anchors[anchorScope]);
    activeIndex = 0;
    changed();
  }

  function clearQuery(): void {
    editor.SetText("");
    onQueryChanged();
  }

  function toggleGroup(group: ProjectGroup, value?: boolean): void {
    const view = derive();
    const next = value ?? !expandedIn(view, group.key);
    if (view.searching) {
      searchExpanded = { ...searchExpanded, [group.key]: next };
      changed();
      return;
    }
    prefs.updateNavigation((draft) => {
      draft.expanded[group.key] = next;
    });
    changed();
  }

  function primary(row: Row | undefined): void {
    if (!row) return;
    if (row.kind === "session") void actions.open(row.entry);
    else if (row.kind === "project" && row.group.entries.length) toggleGroup(row.group);
    else if (row.kind === "more") showMore(row.group);
  }

  function showMore(group: ProjectGroup): void {
    prefs.updateNavigation((draft) => {
      draft.limits[group.key] = (draft.limits[group.key] ?? DEFAULT_LIMIT) + LIMIT_STEP;
    });
    changed();
  }

  function moveTo(target: number): void {
    const { rows } = derive();
    if (!rows.length) return;
    const clamped = Math.min(Math.max(target, 0), rows.length - 1);
    setActive(rows, nearestSelectable(rows, clamped, clamped >= activeIndex ? 1 : -1));
    changed();
  }

  function moveBy(step: number): void {
    const { rows } = derive();
    if (!rows.length) return;
    setActive(rows, move(rows, activeIndex, step));
    changed();
  }

  const changedConn = editor.Changed.Connect(onQueryChanged);
  const keyConn = editor.KeyPressed.Connect((key) => fieldKey(key));

  function fieldKey(key: string): void {
    beginBrowsing();
    if (key === "ArrowDown") moveBy(1);
    else if (key === "ArrowUp") moveBy(-1);
    else if (key === "Escape") {
      if (editor.Text() !== "") clearQuery();
      else deps.close();
    }
  }

  return {
    editor,
    reset() {
      pendingExpand?.cancel();
      pendingExpand = undefined;
      pendingClear?.cancel();
      pendingClear = undefined;
      scope = prefs.navigation().scope;
      searchExpanded = {};
      activeKey = undefined;
      activeIndex = 0;
      orderFrozen = false;
      projectOrder.clear();
      sessionOrder.clear();
      restored = false;
      browsing = false;
      range = undefined;
      anchors = {};
      lastQuery = "";
      editor.SetText("");
      stateVersion++;
    },
    persist() {
      const pending = anchors;
      anchors = {};
      if (!Object.keys(pending).length) return;
      prefs.updateNavigation((draft) => {
        Object.assign(draft.anchors, pending);
      });
    },
    rows: () => derive().rows,
    structureVersion() {
      derive();
      return structure.version;
    },
    activeIndex() {
      derive();
      return activeIndex;
    },
    scope: () => derive().scope,
    hasCurrentProject: () => derive().currentProject !== undefined,
    hiddenCount: () => Object.keys(prefs.hidden()).length,
    searching: () => derive().searching,
    setScope(next) {
      beginBrowsing();
      scope = next;
      searchExpanded = {};
      if (next !== "hidden") {
        prefs.updateNavigation((draft) => {
          draft.scope = next;
        });
      }
      activeKey = undefined;
      activeIndex = 0;
      changed();
    },
    clearQuery,
    banner() {
      if (!store.failed() && !store.backfillFailed()) return undefined;
      if (store.backfillFailed()) return "backfillFailed";
      return derive().allCount ? "unavailable" : "failed";
    },
    topError: () => derive().topError,
    showSkeleton() {
      const view = derive();
      return !view.allCount && view.scope !== "hidden" && store.initialLoading();
    },
    empty() {
      const view = derive();
      if (view.rows.length || store.loading()) return undefined;
      if (store.failed() || store.backfillFailed()) return "incomplete";
      return view.searching ? "noResults" : "empty";
    },
    loading() {
      if (!store.loading()) return undefined;
      return store.backfilling() && !store.initialLoading() ? "loadingMore" : "loading";
    },
    retry: () => store.refresh(),
    submit() {
      beginBrowsing();
      const { rows } = derive();
      primary(rows[activeIndex]);
    },
    listKey(key) {
      beginBrowsing();
      const { rows } = derive();
      const row = rows[activeIndex];
      switch (key) {
        case "ArrowDown":
          return moveBy(1);
        case "ArrowUp":
          return moveBy(-1);
        case "PageDown":
          return moveTo(activeIndex + PAGE_ROWS);
        case "PageUp":
          return moveTo(activeIndex - PAGE_ROWS);
        case "Home":
          return moveTo(0);
        case "End":
          return moveTo(rows.length - 1);
        case "Enter":
          return primary(row);
        case "ArrowRight":
          if (row?.kind === "project" && row.group.entries.length) toggleGroup(row.group, true);
          return;
        case "ArrowLeft":
          if (row?.kind === "project") {
            if (row.group.entries.length) toggleGroup(row.group, false);
            return;
          }
          setActive(rows, projectRowOf(rows, activeIndex));
          changed();
          return;
      }
    },
    press(index) {
      beginBrowsing();
      const { rows } = derive();
      setActive(rows, index);
      changed();
      primary(rows[index]);
    },
    freezeOrder() {
      orderFrozen = true;
    },
    visibleRowsChanged(first, last) {
      range = { first, last };
      const view = derive();
      if (!browsing || view.searching || view.scope === "hidden") return;
      const row = view.rows[first];
      if (row) anchors[scrollKey(view)] = row.key;
    },
    visibleRange: () => range,
    scrolled: beginBrowsing,
    saveHotState() {
      return {
        scope,
        searchExpanded,
        activeKey: activeKey ?? null,
        orderFrozen,
        projectOrder: [...projectOrder.keys()],
        sessionOrder: [...sessionOrder.keys()],
        restored,
        browsing,
      };
    },
    loadHotState(raw) {
      if (!isRecord(raw)) return;
      if (
        !isScope(raw.scope) ||
        !isBooleanRecord(raw.searchExpanded) ||
        !(raw.activeKey === null || typeof raw.activeKey === "string") ||
        typeof raw.orderFrozen !== "boolean" ||
        !isStringArray(raw.projectOrder) ||
        !isStringArray(raw.sessionOrder) ||
        typeof raw.restored !== "boolean" ||
        typeof raw.browsing !== "boolean"
      ) {
        return;
      }
      scope = raw.scope;
      searchExpanded = copyBooleanRecord(raw.searchExpanded);
      activeKey = raw.activeKey ?? undefined;
      orderFrozen = raw.orderFrozen;
      projectOrder.clear();
      raw.projectOrder.forEach((key, index) => projectOrder.set(key, index));
      sessionOrder.clear();
      raw.sessionOrder.forEach((key, index) => sessionOrder.set(key, index));
      restored = raw.restored;
      browsing = raw.browsing;
      lastQuery = editor.Text();
      stateVersion++;
    },
    dispose() {
      pendingExpand?.cancel();
      pendingExpand = undefined;
      pendingClear?.cancel();
      pendingClear = undefined;
      changedConn.Disconnect();
      keyConn.Disconnect();
    },
  };
}
