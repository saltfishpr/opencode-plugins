import type { ActionError, Actions } from "./actions";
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
  type Snapshot,
} from "./model";
import { DEFAULT_LIMIT, type NavigationPrefs, type Prefs } from "./prefs";
import { resolveCurrentSession, type CurrentSession, type SessionStore, type SyncStatus } from "./session-store";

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
  | { readonly kind: "more"; readonly key: string; readonly group: ProjectGroup; readonly remaining: number };

export type InlineError = { readonly entryKey: string; readonly message: string };
export type Banner = "backfillFailed" | "unavailable" | "failed";
export type EmptyState = "incomplete" | "noResults" | "empty";

export type ViewModel = {
  readonly rows: readonly Row[];
  /** Changes only when the row keys or their order change. */
  readonly structureKey: string;
  readonly activeIndex: number;
  /** The scope in effect: falls back to `all` when no project is current or nothing is hidden. */
  readonly scope: Scope;
  readonly hasCurrentProject: boolean;
  readonly hiddenCount: number;
  readonly searching: boolean;
  readonly banner?: Banner;
  /** An action error belonging to a visible session row. */
  readonly inlineError?: InlineError;
  /** An action error whose target row is not shown inline. */
  readonly topError?: string;
  readonly showSkeleton: boolean;
  readonly empty?: EmptyState;
  /** The loading line under the list, while any server still loads. */
  readonly loading?: "loading" | "loadingMore";
};

export type Navigator = {
  /** The search field's content; the host keeps it across hot reloads. */
  readonly editor: Editor;
  /** Starts a fresh browse for a newly opened navigator. */
  reset(): void;
  /** Pure projection of the current state into a renderable view model. */
  project(current?: CurrentSession): ViewModel;
  /** Reconciles rank freezing and focus when the session store updates. */
  onStoreChanged(): void;
  /** Reconciles scope and focus when hidden projects change (including across windows). */
  onHiddenChanged(): void;
  setScope(scope: Scope): void;
  clearQuery(): void;
  retry(): void;
  submit(): void;
  /** Keys the list frame takes, by `UiEvent.keyName`. */
  listKey(key: string): void;
  press(index: number): void;
  saveHotState(): unknown;
  loadHotState(raw: unknown): void;
  /** Disconnects editor listeners. */
  dispose(): void;
};

type ProjectRow = Extract<Row, { kind: "project" }>;

type NavState = {
  scope: Scope;
  searchExpanded: Record<string, boolean>;
  activeKey: string | undefined;
  activeIndex: number;
  orderFrozen: boolean;
  readonly frozenProjectRank: Map<string, number>;
  readonly frozenSessionRank: Map<string, number>;
  /** Keeps the current project expanded on open without mutating persisted prefs. */
  forceExpandCurrent: boolean;
  /** Tracks whether opening focus is still waiting to land on the current session. */
  initialFocusPending: boolean;
  lastQuery: string;
};

type ProjectionInputs = {
  readonly snapshots: ReadonlyMap<string, Snapshot>;
  readonly groups: readonly ProjectGroup[];
  readonly sync: SyncStatus;
  readonly navPrefs: Readonly<NavigationPrefs>;
  readonly hidden: Readonly<Record<string, true>>;
  readonly error: ActionError | undefined;
  readonly query: string;
  readonly locale: string;
  readonly current: CurrentSession | undefined;
  readonly state: Readonly<NavState>;
};

type Projection = {
  readonly vm: ViewModel;
  readonly ordered: readonly ProjectGroup[];
  readonly currentProject?: string;
};

const PAGE_ROWS = 10;
const LIMIT_STEP = 8;

const isScope = (value: unknown): value is Scope => value === "all" || value === "current" || value === "hidden";

function projectRowOf(rows: readonly Row[], index: number): number {
  for (let i = index; i >= 0; i--) if (rows[i]?.kind === "project") return i;
  return Math.max(index, 0);
}

function projectAll(inputs: ProjectionInputs): Projection {
  const { snapshots, groups: all, sync, navPrefs, hidden, error, query, locale, current, state } = inputs;
  const currentEntry = current ? entryKey(current.server, current.id) : undefined;
  const currentGroup = currentEntry
    ? all.find((group) => group.entries.some((entry) => entry.key === currentEntry))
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

  const hiddenCount = Object.keys(hidden).length;
  const effectiveScope: Scope =
    (state.scope === "current" && !currentProject) || (state.scope === "hidden" && !hiddenCount) ? "all" : state.scope;
  const terms = query.trim().toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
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

  const frozen = state.orderFrozen;
  const ranked = [...available.values()].map((group) => {
    let topTime = 0;
    for (const entry of group.entries) topTime = Math.max(topTime, sessionActivityTime(entry.session));
    const entries = [...group.entries].sort(
      (a, b) =>
        Number(b.key === currentEntry) - Number(a.key === currentEntry) ||
        (frozen ? (state.frozenSessionRank.get(a.key) ?? Infinity) : Infinity) -
          (frozen ? (state.frozenSessionRank.get(b.key) ?? Infinity) : Infinity) ||
        sessionActivityTime(b.session) - sessionActivityTime(a.session),
    );
    return { group: { ...group, entries }, topTime };
  });
  ranked.sort(
    (a, b) =>
      Number(b.group.key === currentProject) - Number(a.group.key === currentProject) ||
      (frozen ? (state.frozenProjectRank.get(a.group.key) ?? Infinity) : Infinity) -
        (frozen ? (state.frozenProjectRank.get(b.group.key) ?? Infinity) : Infinity) ||
      b.topTime - a.topTime,
  );
  const ordered = ranked.map((item) => item.group);

  const filtered = ordered.flatMap((group) => {
    if ((hidden[group.key] === true) !== (effectiveScope === "hidden")) return [];
    if (effectiveScope === "current" && group.key !== currentProject) return [];
    if (!searching) return [group];
    const projectText = `${group.name} ${group.directory}`.toLocaleLowerCase(locale);
    if (!group.entries.length) return terms.every((term) => projectText.includes(term)) ? [group] : [];
    const entries = group.entries.filter((entry) => {
      const text = `${projectText} ${entry.session.title ?? ""} ${entry.session.directory}`.toLocaleLowerCase(locale);
      return terms.every((term) => text.includes(term));
    });
    return entries.length ? [{ ...group, entries }] : [];
  });

  const rows: Row[] = [];
  let inlineError: InlineError | undefined;
  for (const group of filtered) {
    const expanded = searching
      ? (state.searchExpanded[group.key] ?? true)
      : (state.forceExpandCurrent && group.key === currentProject) ||
        (navPrefs.expanded[group.key] ?? group.key === currentProject);
    rows.push({ kind: "project", key: `project:${group.key}`, group, expanded });
    if (!group.entries.length || !expanded) continue;
    const visible = searching ? group.entries : group.entries.slice(0, navPrefs.limits[group.key] ?? DEFAULT_LIMIT);
    for (const entry of visible) {
      rows.push({ kind: "session", key: `session:${entry.key}`, entry, group, current: entry.key === currentEntry });
      if (error?.key === entry.key) inlineError = { entryKey: entry.key, message: error.message };
    }
    const remaining = group.entries.length - visible.length;
    if (remaining > 0) rows.push({ kind: "more", key: `more:${group.key}`, group, remaining });
  }

  let activeIndex = 0;
  if (rows.length) {
    const currentIdx =
      state.initialFocusPending && !searching && effectiveScope !== "hidden" && currentEntry
        ? rows.findIndex((row) => row.key === `session:${currentEntry}`)
        : -1;
    if (currentIdx !== -1) {
      activeIndex = currentIdx;
    } else {
      const found = state.activeKey === undefined ? -1 : rows.findIndex((row) => row.key === state.activeKey);
      if (found !== -1) activeIndex = found;
      else if (state.activeKey?.startsWith("project:")) {
        // A hidden or removed project hands the highlight to the project that took its place.
        const next = rows.findIndex((row, index) => row.kind === "project" && index >= state.activeIndex);
        activeIndex = next !== -1 ? next : projectRowOf(rows, rows.length - 1);
      } else {
        activeIndex = Math.min(Math.max(state.activeIndex, 0), rows.length - 1);
      }
    }
  }

  const banner: Banner | undefined = sync.backfillFailed
    ? "backfillFailed"
    : sync.failed
      ? all.length
        ? "unavailable"
        : "failed"
      : undefined;
  const empty: EmptyState | undefined =
    rows.length || sync.loading
      ? undefined
      : sync.failed || sync.backfillFailed
        ? "incomplete"
        : searching
          ? "noResults"
          : "empty";

  return {
    ordered,
    currentProject,
    vm: {
      rows,
      structureKey: rows.map((row) => row.key).join("\x1f"),
      activeIndex,
      scope: effectiveScope,
      hasCurrentProject: currentProject !== undefined,
      hiddenCount,
      searching,
      banner,
      inlineError,
      topError: error && !inlineError ? error.message : undefined,
      showSkeleton: !all.length && effectiveScope !== "hidden" && sync.initialLoading,
      empty,
      loading: !sync.loading ? undefined : sync.backfilling && !sync.initialLoading ? "loadingMore" : "loading",
    },
  };
}

export function createNavigator(
  ctx: WindowContext,
  deps: { store: SessionStore; prefs: Prefs; actions: Actions; notify(): void; close(): void },
): Navigator {
  const Sessions = ctx.GetService("Sessions");
  const I18n = ctx.GetService("I18n");
  const { store, prefs, actions } = deps;
  const editor = ctx.CreateEditor("");

  const state: NavState = {
    scope: prefs.navigation().scope,
    searchExpanded: {},
    activeKey: undefined,
    activeIndex: 0,
    orderFrozen: false,
    frozenProjectRank: new Map(),
    frozenSessionRank: new Map(),
    forceExpandCurrent: true,
    initialFocusPending: true,
    lastQuery: "",
  };

  let groupsCache: { version: number; groups: ProjectGroup[] } | undefined;

  function compute(current: CurrentSession | undefined = resolveCurrentSession(Sessions)): Projection {
    const version = store.version();
    if (groupsCache?.version !== version) groupsCache = { version, groups: groupSessions(store.snapshots()) };
    return projectAll({
      snapshots: store.snapshots(),
      groups: groupsCache.groups,
      sync: store.syncStatus(),
      navPrefs: prefs.navigation(),
      hidden: prefs.hidden(),
      error: actions.error(),
      query: editor.Text(),
      locale: I18n.Locale().tag,
      current,
      state,
    });
  }

  function clearSelection(): void {
    state.searchExpanded = {};
    state.activeKey = undefined;
    state.activeIndex = 0;
  }

  function recordRanks(ordered: readonly ProjectGroup[]): void {
    for (const group of ordered) {
      if (!state.frozenProjectRank.has(group.key)) state.frozenProjectRank.set(group.key, state.frozenProjectRank.size);
      for (const entry of group.entries) {
        if (!state.frozenSessionRank.has(entry.key)) {
          state.frozenSessionRank.set(entry.key, state.frozenSessionRank.size);
        }
      }
    }
    state.orderFrozen = true;
  }

  function setActive(rows: readonly Row[], index: number): void {
    const row = rows[index];
    state.activeIndex = row ? index : 0;
    state.activeKey = row?.key;
  }

  function interact(): Projection {
    const result = compute();
    if (!state.orderFrozen) recordRanks(result.ordered);
    state.initialFocusPending = false;
    return result;
  }

  function syncActiveAfterDataChange(current: CurrentSession | undefined, loading: boolean, freeze: boolean): void {
    const { vm, ordered } = compute(current);
    if (freeze && (!loading || state.orderFrozen)) recordRanks(ordered);
    if (state.initialFocusPending) {
      const currentEntry = current ? entryKey(current.server, current.id) : undefined;
      const settled = currentEntry !== undefined && vm.rows[vm.activeIndex]?.key === `session:${currentEntry}`;
      if (settled || !loading) {
        setActive(vm.rows, vm.activeIndex);
        state.initialFocusPending = false;
      }
      return;
    }
    setActive(vm.rows, vm.activeIndex);
  }

  function onQueryChanged(): void {
    const query = editor.Text();
    if (query === state.lastQuery) return;
    state.lastQuery = query;
    interact();
    if (query.trim() !== "") state.forceExpandCurrent = false;
    clearSelection();
    deps.notify();
  }

  function clearQuery(): void {
    if (editor.Text() === "" && state.lastQuery === "") return;
    editor.SetText("");
    onQueryChanged();
  }

  function toggleGroup(row: ProjectRow, searching: boolean, currentProject: string | undefined, value?: boolean): void {
    const next = value ?? !row.expanded;
    if (next === row.expanded) return;
    if (searching) {
      state.searchExpanded = { ...state.searchExpanded, [row.group.key]: next };
      deps.notify();
      return;
    }
    if (!next && row.group.key === currentProject) state.forceExpandCurrent = false;
    prefs.updateNavigation((draft) => {
      draft.expanded[row.group.key] = next;
    });
    deps.notify();
  }

  function primary(row: Row | undefined, searching: boolean, currentProject: string | undefined): void {
    if (!row) return;
    if (row.kind === "session") actions.open(row.entry);
    else if (row.kind === "project" && row.group.entries.length) toggleGroup(row, searching, currentProject);
    else if (row.kind === "more") {
      prefs.updateNavigation((draft) => {
        draft.limits[row.group.key] = (draft.limits[row.group.key] ?? DEFAULT_LIMIT) + LIMIT_STEP;
      });
      deps.notify();
    }
  }

  function moveTo(rows: readonly Row[], target: number): void {
    if (!rows.length) return;
    setActive(rows, Math.min(Math.max(target, 0), rows.length - 1));
    deps.notify();
  }

  const changedConn = editor.Changed.Connect(onQueryChanged);
  const keyConn = editor.KeyPressed.Connect((key) => {
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Escape") return;
    const { vm } = interact();
    if (key === "ArrowDown") moveTo(vm.rows, vm.activeIndex + 1);
    else if (key === "ArrowUp") moveTo(vm.rows, vm.activeIndex - 1);
    else if (editor.Text() !== "") clearQuery();
    else deps.close();
  });

  return {
    editor,
    reset() {
      state.scope = prefs.navigation().scope;
      clearSelection();
      state.orderFrozen = false;
      state.frozenProjectRank.clear();
      state.frozenSessionRank.clear();
      state.forceExpandCurrent = true;
      state.initialFocusPending = true;
      state.lastQuery = "";
      editor.SetText("");
    },
    project: (current) => compute(current).vm,
    onStoreChanged() {
      syncActiveAfterDataChange(resolveCurrentSession(Sessions), store.syncStatus().loading, true);
    },
    onHiddenChanged() {
      if (state.scope === "hidden" && Object.keys(prefs.hidden()).length === 0) {
        state.scope = "all";
        clearSelection();
        if (editor.Text() !== "") {
          state.lastQuery = "";
          editor.SetText("");
        }
        deps.notify();
        return;
      }
      syncActiveAfterDataChange(resolveCurrentSession(Sessions), store.syncStatus().loading, false);
      deps.notify();
    },
    setScope(next) {
      interact();
      state.scope = next;
      if (next !== "hidden") {
        prefs.updateNavigation((draft) => {
          draft.scope = next;
        });
      }
      clearSelection();
      deps.notify();
    },
    clearQuery,
    retry: () => store.refresh(),
    submit() {
      const { vm, currentProject } = interact();
      setActive(vm.rows, vm.activeIndex);
      primary(vm.rows[vm.activeIndex], vm.searching, currentProject);
    },
    listKey(key) {
      const { vm, currentProject } = interact();
      const { rows, activeIndex, searching } = vm;
      if (!rows.length) return;
      const row = rows[activeIndex];
      switch (key) {
        case "ArrowDown":
          return moveTo(rows, activeIndex + 1);
        case "ArrowUp":
          return moveTo(rows, activeIndex - 1);
        case "PageDown":
          return moveTo(rows, activeIndex + PAGE_ROWS);
        case "PageUp":
          return moveTo(rows, activeIndex - PAGE_ROWS);
        case "Home":
          return moveTo(rows, 0);
        case "End":
          return moveTo(rows, rows.length - 1);
        case "Enter":
          setActive(rows, activeIndex);
          return primary(row, searching, currentProject);
        case "ArrowRight":
          setActive(rows, activeIndex);
          if (row?.kind === "project" && row.group.entries.length) toggleGroup(row, searching, currentProject, true);
          return;
        case "ArrowLeft":
          if (row?.kind === "project") {
            setActive(rows, activeIndex);
            if (row.group.entries.length) toggleGroup(row, searching, currentProject, false);
            return;
          }
          setActive(rows, projectRowOf(rows, activeIndex));
          deps.notify();
          return;
      }
    },
    press(index) {
      const { vm, currentProject } = interact();
      setActive(vm.rows, index);
      deps.notify();
      primary(vm.rows[index], vm.searching, currentProject);
    },
    saveHotState: () => ({ scope: state.scope, activeKey: state.activeKey ?? null }),
    loadHotState(raw) {
      if (!isRecord(raw)) return;
      if (!isScope(raw.scope) || !(raw.activeKey === null || typeof raw.activeKey === "string")) return;
      state.scope = raw.scope === "hidden" && Object.keys(prefs.hidden()).length === 0 ? "all" : raw.scope;
      state.activeKey = raw.activeKey ?? undefined;
      state.activeIndex = 0;
      state.initialFocusPending = state.activeKey === undefined;
      state.forceExpandCurrent = true;
      state.lastQuery = editor.Text();
    },
    dispose() {
      changedConn.Disconnect();
      keyConn.Disconnect();
    },
  };
}
