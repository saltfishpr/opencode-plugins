import type { ActionError, Actions, ActiveOp } from "./actions";
import {
  directoryName,
  entryKey,
  groupKey,
  groupSessions,
  isRecord,
  isServerReady,
  projectAtCanonical,
  projectForLocation,
  resolveCurrentSession,
  sessionActivityTime,
  splitGroupKey,
  type CurrentSession,
  type Entry,
  type ProjectGroup,
  type SessionRecord,
  type Snapshot,
} from "./model";
import { DEFAULT_LIMIT, type NavigationPrefs, type Prefs } from "./prefs";
import type { BranchItem, DataChangeKind, SessionData, SessionStatusLabel, SyncStatus } from "./session-data";

export type Scope = "all" | "current" | "hidden";

export type ProjectRow = {
  readonly kind: "project";
  readonly key: string;
  readonly group: ProjectGroup;
  readonly expanded: boolean;
};

export type SessionRow = {
  readonly kind: "session";
  readonly key: string;
  readonly entry: Entry;
  readonly group: ProjectGroup;
  readonly current: boolean;
};

export type MoreRow = {
  readonly kind: "more";
  readonly key: string;
  readonly group: ProjectGroup;
  readonly remaining: number;
};

export type Row = ProjectRow | SessionRow | MoreRow;

export type InlineError = { readonly entryKey: string; readonly message: string };
export type Banner = "backfillFailed" | "unavailable" | "failed";
export type EmptyState = "incomplete" | "noResults" | "empty";

export type RenderContext = {
  readonly current: CurrentSession | undefined;
  readonly serversCount: number;
  readonly serverNames: ReadonlyMap<string, string>;
  readonly writable: ReadonlyMap<string, boolean>;
  readonly op: ActiveOp | undefined;
  readonly locked: boolean;
  readonly error: ActionError | undefined;
  readonly queryText: string;
  readonly now: number;
  readonly themeKey: string;
  readonly reducedMotion: boolean;
  readonly memoKey: string;
};

export type RenderFrame = {
  readonly rows: readonly Row[];
  readonly structureKey: string;
  readonly activeIndex: number;
  readonly scope: Scope;
  readonly hasCurrentProject: boolean;
  readonly hiddenCount: number;
  readonly searching: boolean;
  readonly banner?: Banner;
  readonly inlineError?: InlineError;
  readonly topError?: string;
  readonly showSkeleton: boolean;
  readonly empty?: EmptyState;
  readonly loading?: "loading" | "loadingMore";
  readonly op?: ActiveOp;
  readonly locked: boolean;
  readonly serverLabel: (group: ProjectGroup) => string | undefined;
  readonly status: (server: string, session: SessionRecord) => SessionStatusLabel | undefined;
  readonly branch: (server: string, directory: string) => string | undefined;
};

export type NavigatorController = {
  /** The search field's content; the host keeps it across hot reloads. */
  readonly editor: Editor;
  /** Reads scroll-independent reactive host scalars outside `view.Memo`. */
  prepareRender(view: View): RenderContext;
  /** Pure two-stage projection safe inside `view.Memo`. */
  buildFrame(renderCtx: RenderContext): RenderFrame;
  setScope(scope: Scope): void;
  clearQuery(): void;
  retry(): void;
  submit(): void;
  /** Keys the list frame takes, by `UiEvent.keyName`. */
  listKey(key: string): void;
  press(index: number): void;
  onVisibleRows(first: number, last: number): void;
  createSession(group: ProjectGroup): void;
  hideProject(group: ProjectGroup): void;
  restoreProject(group: ProjectGroup): void;
  deleteProject(group: ProjectGroup): void;
  archiveSession(entry: Entry): void;
  deleteSession(entry: Entry): void;
  saveHotState(): unknown;
  loadHotState(raw: unknown): void;
  open(): void;
  close(): void;
  onDataChanged(kind: DataChangeKind): void;
  deactivate(): void;
  dispose(): void;
};

type StructureProjection = {
  readonly key: string;
  readonly rows: readonly Row[];
  readonly rowIndexByKey: ReadonlyMap<string, number>;
  readonly structureKey: string;
  readonly ordered: readonly ProjectGroup[];
  readonly currentProject?: string;
  readonly scope: Scope;
  readonly hasCurrentProject: boolean;
  readonly hiddenCount: number;
  readonly searching: boolean;
  readonly banner?: Banner;
  readonly showSkeleton: boolean;
  readonly empty?: EmptyState;
  readonly loading?: "loading" | "loadingMore";
};

type NavState = {
  viewingHidden: boolean;
  searchExpanded: Record<string, boolean>;
  searchExpandedVersion: number;
  activeKey: string | undefined;
  activeIndex: number;
  orderFrozen: boolean;
  rankVersion: number;
  readonly frozenProjectRank: Map<string, number>;
  readonly frozenSessionRank: Map<string, number>;
  /** Keeps the current project expanded on open without mutating persisted prefs. */
  forceExpandCurrent: boolean;
  /** Tracks whether opening focus is still waiting to land on the current session. */
  initialFocusPending: boolean;
  lastQuery: string;
};

const PAGE_ROWS = 10;
const LIMIT_STEP = 8;
const CLOCK_SECONDS = 60;
const INITIAL_PREFETCH_ROWS = 30;
const PREFETCH_MARGIN = 5;

const isScope = (value: unknown): value is Scope => value === "all" || value === "current" || value === "hidden";

function projectRowOf(rows: readonly Row[], index: number): number {
  for (let i = index; i >= 0; i--) if (rows[i]?.kind === "project") return i;
  return Math.max(index, 0);
}

function projectStructure(inputs: {
  readonly cacheKey: string;
  readonly snapshots: ReadonlyMap<string, Snapshot>;
  readonly groups: readonly ProjectGroup[];
  readonly sync: SyncStatus;
  readonly navPrefs: Readonly<NavigationPrefs>;
  readonly hidden: Readonly<Record<string, true>>;
  readonly viewingHidden: boolean;
  readonly query: string;
  readonly locale: string;
  readonly current: CurrentSession | undefined;
  readonly state: Readonly<NavState>;
}): StructureProjection {
  const {
    cacheKey,
    snapshots,
    groups: all,
    sync,
    navPrefs,
    hidden,
    viewingHidden,
    query,
    locale,
    current,
    state,
  } = inputs;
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
  const desiredScope: Scope = viewingHidden ? "hidden" : navPrefs.scope;
  const effectiveScope: Scope =
    (desiredScope === "current" && !currentProject) || (desiredScope === "hidden" && !hiddenCount)
      ? "all"
      : desiredScope;
  const terms = query.trim().toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;

  const available = new Map(all.map((group) => [group.key, group]));
  // Hidden projects stay restorable without a server or a cached session.
  for (const hiddenKey of Object.keys(hidden)) {
    if (available.has(hiddenKey)) continue;
    const parts = splitGroupKey(hiddenKey);
    if (!parts) continue;
    const project = projectAtCanonical(parts.directory, snapshots.get(parts.server)?.projects ?? []);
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
  const rowIndexByKey = new Map<string, number>();
  for (const group of filtered) {
    const expanded = searching
      ? (state.searchExpanded[group.key] ?? true)
      : (state.forceExpandCurrent && group.key === currentProject) ||
        (navPrefs.expanded[group.key] ?? group.key === currentProject);
    const projectRowKey = `project:${group.key}`;
    rowIndexByKey.set(projectRowKey, rows.length);
    rows.push({ kind: "project", key: projectRowKey, group, expanded });
    if (!group.entries.length || !expanded) continue;
    const visible = searching ? group.entries : group.entries.slice(0, navPrefs.limits[group.key] ?? DEFAULT_LIMIT);
    for (const entry of visible) {
      const sessionRowKey = `session:${entry.key}`;
      rowIndexByKey.set(sessionRowKey, rows.length);
      rows.push({ kind: "session", key: sessionRowKey, entry, group, current: entry.key === currentEntry });
    }
    const remaining = group.entries.length - visible.length;
    if (remaining > 0) {
      const moreRowKey = `more:${group.key}`;
      rowIndexByKey.set(moreRowKey, rows.length);
      rows.push({ kind: "more", key: moreRowKey, group, remaining });
    }
  }

  // Suppress failure banner while any server is still on its initial load and nothing has loaded yet.
  const banner: Banner | undefined = sync.backfillFailed
    ? "backfillFailed"
    : sync.initialLoading && !all.length
      ? undefined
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
    key: cacheKey,
    rows,
    rowIndexByKey,
    structureKey: rows.map((row) => row.key).join("\x1f"),
    ordered,
    currentProject,
    scope: effectiveScope,
    hasCurrentProject: currentProject !== undefined,
    hiddenCount,
    searching,
    banner,
    showSkeleton: !all.length && effectiveScope !== "hidden" && sync.initialLoading,
    empty,
    loading: !sync.loading ? undefined : sync.backfilling && !sync.initialLoading ? "loadingMore" : "loading",
  };
}

function resolveActiveIndex(
  struct: StructureProjection,
  state: Readonly<NavState>,
  current: CurrentSession | undefined,
): number {
  const { rows, rowIndexByKey, searching, scope } = struct;
  if (!rows.length) return 0;
  if (state.initialFocusPending && !searching && scope !== "hidden" && current) {
    const currentIdx = rowIndexByKey.get(`session:${entryKey(current.server, current.id)}`);
    if (currentIdx !== undefined) return currentIdx;
  }
  if (state.activeKey !== undefined) {
    const found = rowIndexByKey.get(state.activeKey);
    if (found !== undefined) return found;
    if (state.activeKey.startsWith("project:")) {
      // A hidden or removed project hands the highlight to the project that took its place.
      const next = rows.findIndex((row, index) => row.kind === "project" && index >= state.activeIndex);
      return next !== -1 ? next : projectRowOf(rows, rows.length - 1);
    }
  }
  return Math.min(Math.max(state.activeIndex, 0), rows.length - 1);
}

export function createNavigator(
  ctx: WindowContext,
  deps: {
    data: SessionData;
    prefs: Prefs;
    actions: Actions;
    notify(): void;
    version(): number;
    dialogId: string;
  },
): NavigatorController {
  const Sessions = ctx.GetService("Sessions");
  const Servers = ctx.GetService("Servers");
  const App = ctx.GetService("App");
  const Dialog = ctx.GetService("Dialog");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const System = ctx.GetService("System");
  const { data, prefs, actions, dialogId } = deps;
  const editor = ctx.CreateEditor("");

  let active = false;
  let now = System.Now();
  let clock: TaskHandle | undefined;
  let pendingActivate: TaskHandle | undefined;
  let pendingFocus: TaskHandle | undefined;
  let pendingPrefetch: TaskHandle | undefined;
  let hiddenConn: Connection | undefined;
  let visibleRange: { readonly first: number; readonly last: number } | undefined;
  let lastPrefetchedKey = "";

  const state: NavState = {
    viewingHidden: false,
    searchExpanded: {},
    searchExpandedVersion: 0,
    activeKey: undefined,
    activeIndex: 0,
    orderFrozen: false,
    rankVersion: 0,
    frozenProjectRank: new Map(),
    frozenSessionRank: new Map(),
    forceExpandCurrent: true,
    initialFocusPending: true,
    lastQuery: "",
  };

  let groupsCache: { version: number; groups: ProjectGroup[] } | undefined;
  let structureCache: StructureProjection | undefined;

  function currentKeyOf(current: CurrentSession | undefined): string {
    return current ? `${current.server}\0${current.id}\0${current.directory}\0${current.projectID ?? ""}` : "";
  }

  function getStructure(
    current: CurrentSession | undefined = resolveCurrentSession(Sessions, App),
  ): StructureProjection {
    const dataVersion = data.structureVersion();
    if (groupsCache?.version !== dataVersion) {
      groupsCache = { version: dataVersion, groups: groupSessions(data.snapshots()) };
    }
    const query = editor.Text();
    const locale = I18n.Locale().tag;
    const prefsVersion = prefs.version();
    const cacheKey = [
      dataVersion,
      prefsVersion,
      query,
      state.viewingHidden ? 1 : 0,
      currentKeyOf(current),
      locale,
      state.rankVersion,
      state.searchExpandedVersion,
      state.forceExpandCurrent ? 1 : 0,
    ].join("|");
    if (structureCache?.key === cacheKey) return structureCache;
    structureCache = projectStructure({
      cacheKey,
      snapshots: data.snapshots(),
      groups: groupsCache.groups,
      sync: data.syncStatus(),
      navPrefs: prefs.navigation(),
      hidden: prefs.hidden(),
      viewingHidden: state.viewingHidden,
      query,
      locale,
      current,
      state,
    });
    return structureCache;
  }

  function prefetchForRows(rows: readonly Row[], first: number, last: number): void {
    const start = Math.max(0, first);
    const end = Math.min(rows.length - 1, last);
    const items: BranchItem[] = [];
    for (let i = start; i <= end; i++) {
      const row = rows[i];
      if (row?.kind === "session") {
        items.push({ server: row.entry.server, directory: row.entry.session.directory });
      }
    }
    if (items.length) data.prefetchBranches(items);
  }

  function ensurePrefetched(struct: StructureProjection, activeIndex: number): void {
    if (!active || !struct.rows.length) return;
    const rangeKey = visibleRange ? `${visibleRange.first}:${visibleRange.last}` : "init";
    const key = `${data.structureVersion()}|${struct.structureKey}|${activeIndex}|${rangeKey}`;
    if (key === lastPrefetchedKey) return;
    lastPrefetchedKey = key;
    if (visibleRange) {
      prefetchForRows(struct.rows, visibleRange.first - PREFETCH_MARGIN, visibleRange.last + PREFETCH_MARGIN);
    } else {
      prefetchForRows(struct.rows, 0, INITIAL_PREFETCH_ROWS - 1);
    }
    prefetchForRows(struct.rows, activeIndex - PREFETCH_MARGIN, activeIndex + PREFETCH_MARGIN);
  }

  function schedulePrefetch(): void {
    if (!active) return;
    pendingPrefetch ??= task.defer(() => {
      pendingPrefetch = undefined;
      if (!active || task.signal.aborted) return;
      const current = resolveCurrentSession(Sessions, App);
      const struct = getStructure(current);
      ensurePrefetched(struct, resolveActiveIndex(struct, state, current));
    });
  }

  function clearSelection(): void {
    state.searchExpanded = {};
    state.searchExpandedVersion++;
    state.activeKey = undefined;
    state.activeIndex = 0;
    visibleRange = undefined;
    lastPrefetchedKey = "";
  }

  function recordRanks(ordered: readonly ProjectGroup[]): void {
    let changed = false;
    for (const group of ordered) {
      if (!state.frozenProjectRank.has(group.key)) {
        state.frozenProjectRank.set(group.key, state.frozenProjectRank.size);
        changed = true;
      }
      for (const entry of group.entries) {
        if (!state.frozenSessionRank.has(entry.key)) {
          state.frozenSessionRank.set(entry.key, state.frozenSessionRank.size);
          changed = true;
        }
      }
    }
    if (!state.orderFrozen || changed) {
      state.orderFrozen = true;
      state.rankVersion++;
    }
  }

  function setActive(rows: readonly Row[], index: number): void {
    const row = rows[index];
    state.activeIndex = row ? index : 0;
    state.activeKey = row?.key;
  }

  function interact(): { struct: StructureProjection; activeIndex: number } {
    const current = resolveCurrentSession(Sessions, App);
    const struct = getStructure(current);
    const activeIndex = resolveActiveIndex(struct, state, current);
    if (!state.orderFrozen) recordRanks(struct.ordered);
    state.initialFocusPending = false;
    return { struct, activeIndex };
  }

  function syncActiveAfterDataChange(current: CurrentSession | undefined, loading: boolean, freeze: boolean): void {
    const struct = getStructure(current);
    if (freeze && (!loading || state.orderFrozen)) recordRanks(struct.ordered);
    const activeIndex = resolveActiveIndex(struct, state, current);
    if (state.initialFocusPending) {
      const currentEntry = current ? entryKey(current.server, current.id) : undefined;
      const settled = currentEntry !== undefined && struct.rows[activeIndex]?.key === `session:${currentEntry}`;
      if (settled || !loading) {
        setActive(struct.rows, activeIndex);
        state.initialFocusPending = false;
      }
    } else {
      setActive(struct.rows, activeIndex);
    }
    ensurePrefetched(struct, activeIndex);
  }

  function tick(): void {
    clock = task.delay(CLOCK_SECONDS, () => {
      clock = undefined;
      if (!active || task.signal.aborted) return;
      now = System.Now();
      deps.notify();
      tick();
    });
  }

  function resetState(): void {
    state.viewingHidden = false;
    clearSelection();
    state.orderFrozen = false;
    state.rankVersion++;
    state.frozenProjectRank.clear();
    state.frozenSessionRank.clear();
    state.forceExpandCurrent = true;
    state.initialFocusPending = true;
    state.lastQuery = "";
    editor.SetText("");
  }

  function activate(): void {
    if (active) return;
    active = true;
    now = System.Now();
    hiddenConn = prefs.onHiddenChanged(onHiddenChanged);
    data.activate();
    tick();
    schedulePrefetch();
    deps.notify();
  }

  function deactivate(): void {
    pendingActivate?.cancel();
    pendingActivate = undefined;
    pendingFocus?.cancel();
    pendingFocus = undefined;
    pendingPrefetch?.cancel();
    pendingPrefetch = undefined;
    visibleRange = undefined;
    lastPrefetchedKey = "";
    data.deactivate();
    if (!active) return;
    active = false;
    clock?.cancel();
    clock = undefined;
    hiddenConn?.Disconnect();
    hiddenConn = undefined;
    actions.onDialogClosed();
  }

  function open(): void {
    if (Dialog.IsOpen(dialogId)) return;
    // The dialog may have closed without `onDismiss`, such as when the host replaced it.
    deactivate();
    resetState();
    activate();
    Dialog.Open(dialogId);
    pendingFocus = task.defer(() => {
      pendingFocus = undefined;
      if (!task.signal.aborted && active && Dialog.IsOpen(dialogId)) editor.Focus();
    });
  }

  function close(): void {
    deactivate();
    if (Dialog.IsOpen(dialogId)) Dialog.Close();
  }

  function onHiddenChanged(): void {
    if (state.viewingHidden && Object.keys(prefs.hidden()).length === 0) {
      state.viewingHidden = false;
      clearSelection();
      if (editor.Text() !== "") {
        state.lastQuery = "";
        editor.SetText("");
      }
      schedulePrefetch();
      deps.notify();
      return;
    }
    syncActiveAfterDataChange(resolveCurrentSession(Sessions, App), data.syncStatus().loading, false);
    deps.notify();
  }

  function onQueryChanged(): void {
    const query = editor.Text();
    if (query === state.lastQuery) return;
    state.lastQuery = query;
    interact();
    if (query.trim() !== "") state.forceExpandCurrent = false;
    clearSelection();
    schedulePrefetch();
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
      state.searchExpandedVersion++;
      schedulePrefetch();
      deps.notify();
      return;
    }
    if (!next && row.group.key === currentProject) state.forceExpandCurrent = false;
    prefs.updateNavigation((draft) => {
      draft.expanded[row.group.key] = next;
    });
    schedulePrefetch();
    deps.notify();
  }

  function primary(row: Row | undefined, searching: boolean, currentProject: string | undefined): void {
    if (!row) return;
    if (row.kind === "session") actions.openSession(row.entry);
    else if (row.kind === "project" && row.group.entries.length) toggleGroup(row, searching, currentProject);
    else if (row.kind === "more") {
      prefs.updateNavigation((draft) => {
        draft.limits[row.group.key] = (draft.limits[row.group.key] ?? DEFAULT_LIMIT) + LIMIT_STEP;
      });
      schedulePrefetch();
      deps.notify();
    }
  }

  function moveTo(struct: StructureProjection, target: number): void {
    if (!struct.rows.length) return;
    const nextIndex = Math.min(Math.max(target, 0), struct.rows.length - 1);
    setActive(struct.rows, nextIndex);
    ensurePrefetched(struct, nextIndex);
    deps.notify();
  }

  const changedConn = editor.Changed.Connect(onQueryChanged);
  const keyConn = editor.KeyPressed.Connect((key) => {
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Escape") return;
    if (key === "Escape" && editor.Text() === "") {
      close();
      return;
    }
    const { struct, activeIndex } = interact();
    if (key === "ArrowDown") moveTo(struct, activeIndex + 1);
    else if (key === "ArrowUp") moveTo(struct, activeIndex - 1);
    else clearQuery();
  });

  return {
    editor,

    prepareRender(view) {
      // The host keeps the dialog open across a hot reload; pick up where it was.
      if (!active) {
        pendingActivate ??= task.defer(() => {
          pendingActivate = undefined;
          if (!task.signal.aborted && Dialog.IsOpen(dialogId)) activate();
        });
      }
      const current = resolveCurrentSession(Sessions, App);
      const servers = Servers.List();
      const op = actions.op();
      const locked = op !== undefined;
      const error = actions.error();
      const writable = new Map<string, boolean>();
      const serverNames = new Map<string, string>();
      let serversKey = "";
      for (const server of servers) {
        const canWrite = !locked && isServerReady(server, Servers.Health(server.key));
        writable.set(server.key, canWrite);
        serverNames.set(server.key, server.name);
        serversKey += `${server.key}:${server.name}:${canWrite ? 1 : 0}|`;
      }
      const queryText = editor.Text();
      const themeKey = `${Theme.Current().id}|${view.dark}|${view.reducedMotion ? 1 : 0}|${I18n.Locale().id}`;
      const opKey = op ? `${op.target.kind}:${op.target.key}:${op.kind}:${op.phase}` : "";
      const errorKey = error ? `${error.target.kind}:${error.target.key}:${error.message}` : "";
      const memoKey = [
        deps.version(),
        data.structureVersion(),
        data.metaVersion(),
        prefs.version(),
        queryText,
        editor.Version(),
        currentKeyOf(current),
        serversKey,
        themeKey,
        opKey,
        errorKey,
        now,
      ].join("|");

      return {
        current,
        serversCount: servers.length,
        serverNames,
        writable,
        op,
        locked,
        error,
        queryText,
        now,
        themeKey,
        reducedMotion: view.reducedMotion,
        memoKey,
      };
    },

    buildFrame(renderCtx) {
      const struct = getStructure(renderCtx.current);
      const activeIndex = resolveActiveIndex(struct, state, renderCtx.current);
      const error = renderCtx.error;
      let inlineError: InlineError | undefined;
      if (error?.target.kind === "session" && struct.rowIndexByKey.has(`session:${error.target.key}`)) {
        inlineError = { entryKey: error.target.key, message: error.message };
      }
      return {
        rows: struct.rows,
        structureKey: struct.structureKey,
        activeIndex,
        scope: struct.scope,
        hasCurrentProject: struct.hasCurrentProject,
        hiddenCount: struct.hiddenCount,
        searching: struct.searching,
        banner: struct.banner,
        inlineError,
        topError: error && !inlineError ? error.message : undefined,
        showSkeleton: struct.showSkeleton,
        empty: struct.empty,
        loading: struct.loading,
        op: renderCtx.op,
        locked: renderCtx.locked,
        serverLabel: (group) =>
          renderCtx.serversCount > 1 || !renderCtx.serverNames.has(group.server)
            ? (renderCtx.serverNames.get(group.server) ?? group.server)
            : undefined,
        status: (server, session) => data.status(server, session),
        branch: (server, directory) => data.branch(server, directory),
      };
    },

    setScope(next) {
      interact();
      if (next === "hidden") {
        state.viewingHidden = true;
      } else {
        state.viewingHidden = false;
        prefs.updateNavigation((draft) => {
          draft.scope = next;
        });
      }
      clearSelection();
      schedulePrefetch();
      deps.notify();
    },

    clearQuery,
    retry: () => data.refresh(),

    submit() {
      const { struct, activeIndex } = interact();
      setActive(struct.rows, activeIndex);
      primary(struct.rows[activeIndex], struct.searching, struct.currentProject);
    },

    listKey(key) {
      const { struct, activeIndex } = interact();
      const { rows, searching, currentProject } = struct;
      if (!rows.length) return;
      const row = rows[activeIndex];
      switch (key) {
        case "ArrowDown":
          return moveTo(struct, activeIndex + 1);
        case "ArrowUp":
          return moveTo(struct, activeIndex - 1);
        case "PageDown":
          return moveTo(struct, activeIndex + PAGE_ROWS);
        case "PageUp":
          return moveTo(struct, activeIndex - PAGE_ROWS);
        case "Home":
          return moveTo(struct, 0);
        case "End":
          return moveTo(struct, rows.length - 1);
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
          schedulePrefetch();
          deps.notify();
          return;
      }
    },

    press(index) {
      const { struct } = interact();
      setActive(struct.rows, index);
      deps.notify();
      primary(struct.rows[index], struct.searching, struct.currentProject);
    },

    onVisibleRows(first, last) {
      visibleRange = { first, last };
      if (!active) return;
      const current = resolveCurrentSession(Sessions, App);
      const struct = getStructure(current);
      ensurePrefetched(struct, resolveActiveIndex(struct, state, current));
    },

    createSession(group) {
      interact();
      actions.createSession(group);
    },

    hideProject(group) {
      interact();
      actions.hideProject(group);
    },

    restoreProject(group) {
      interact();
      actions.restoreProject(group);
    },

    deleteProject(group) {
      interact();
      void actions.deleteProject(group);
    },

    archiveSession(entry) {
      interact();
      void actions.archiveSession(entry);
    },

    deleteSession(entry) {
      interact();
      void actions.deleteSession(entry);
    },

    saveHotState: () => ({
      scope: state.viewingHidden ? "hidden" : prefs.navigation().scope,
      activeKey: state.activeKey ?? null,
    }),

    loadHotState(raw) {
      if (!isRecord(raw)) return;
      if (!isScope(raw.scope) || !(raw.activeKey === null || typeof raw.activeKey === "string")) return;
      state.viewingHidden = raw.scope === "hidden" && Object.keys(prefs.hidden()).length > 0;
      state.activeKey = raw.activeKey ?? undefined;
      state.activeIndex = 0;
      state.initialFocusPending = state.activeKey === undefined;
      state.forceExpandCurrent = true;
      state.lastQuery = editor.Text();
    },

    open,
    close,

    onDataChanged(kind) {
      if (!active || task.signal.aborted) return;
      if (kind === "structure") {
        syncActiveAfterDataChange(resolveCurrentSession(Sessions, App), data.syncStatus().loading, true);
      }
      deps.notify();
    },

    deactivate,

    dispose() {
      changedConn.Disconnect();
      keyConn.Disconnect();
      deactivate();
    },
  };
}
