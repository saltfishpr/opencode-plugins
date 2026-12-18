import { GLOBAL_PROJECT, pathKey, type Entry, type ProjectGroup, type ProjectRecord } from "./model";
import type { Prefs } from "./prefs";
import { NOT_FOUND, type ServerApi } from "./server-api";
import { isServerAvailable, type SessionStore } from "./session-store";

export type BusyAction = "open" | "archive" | "delete" | "deleteProject";
export type BusyState = { readonly key: string; readonly action: BusyAction };
export type ActionError = { readonly key: string; readonly message: string };

export type Actions = {
  /** The running action and the row key it runs for. */
  busy(): BusyState | undefined;
  /** The last failure and the row key (an entry or a project group) it belongs to. */
  error(): ActionError | undefined;
  /** Changes whenever `busy` or `error` does. */
  version(): number;
  /** An action is running; every other action waits for it. */
  locked(): boolean;
  /** No action is running and `server` is connected and compatible. */
  writable(server: string): boolean;
  open(entry: Entry): Promise<void>;
  /** Opens a new session draft in the project's directory. */
  create(group: ProjectGroup): void;
  archive(entry: Entry): Promise<void>;
  remove(entry: Entry): Promise<void>;
  hideProject(group: ProjectGroup): void;
  restoreProject(group: ProjectGroup): void;
  /** Deletes every session of the project and force-removes its managed worktrees, after a confirmation. */
  deleteProject(group: ProjectGroup): Promise<void>;
  /** Forgets the running action and the error; results of requests still in flight are ignored. */
  reset(): void;
};

export function createActions(
  ctx: WindowContext,
  deps: {
    api: ServerApi;
    store: SessionStore;
    prefs: Prefs;
    notify(): void;
    /** Runs once a session or draft tab took focus. */
    opened(): void;
  },
): Actions {
  const Servers = ctx.GetService("Servers");
  const Tabs = ctx.GetService("Tabs");
  const Dialog = ctx.GetService("Dialog");
  const I18n = ctx.GetService("I18n");
  const { api, store, prefs } = deps;

  let busy: BusyState | undefined;
  let error: ActionError | undefined;
  let version = 0;
  // Bumped on reset, so a closed navigator ignores what its requests answer later.
  let epoch = 0;

  function update(next: { busy?: BusyState; error?: ActionError }): void {
    busy = next.busy;
    error = next.error;
    version++;
    deps.notify();
  }

  function fail(key: string, messageKey: string): void {
    update({ error: { key, message: I18n.T(messageKey) } });
  }

  async function confirm(spec: DialogConfirmSpec): Promise<boolean> {
    try {
      return await Dialog.ConfirmAsync({ ...spec, cancelLabel: I18n.T("cancel"), destructive: true });
    } catch {
      return false;
    }
  }

  function findProjectID(group: ProjectGroup, projects: readonly ProjectRecord[]): string | undefined {
    const root = pathKey(group.directory);
    return projects.find((project) => project.id !== GLOBAL_PROJECT && pathKey(project.canonical) === root)?.id;
  }

  async function listRootSessionIDs(group: ProjectGroup, projectID: string | undefined): Promise<string[] | undefined> {
    const ids = new Set<string>();
    for (const archived of [false, true]) {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        if (task.signal.aborted) return undefined;
        const page = await api.listSessions(group.server, {
          archived,
          project: projectID,
          directory: projectID ? undefined : group.directory,
          cursor,
        });
        if (!page.ok) return undefined;
        for (const session of page.value.sessions) ids.add(session.id);
        cursor = page.value.next && !seenCursors.has(page.value.next) ? page.value.next : undefined;
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
    }
    return [...ids];
  }

  // Keeps going after the navigator closes: a half-deleted project is worse than a finished one.
  async function deleteProjectData(group: ProjectGroup): Promise<boolean> {
    if (task.signal.aborted || !isServerAvailable(Servers, group.server)) return false;
    let projectID = group.projectID ?? findProjectID(group, store.snapshots().get(group.server)?.projects ?? []);
    if (!projectID) {
      const projects = await api.listProjects(group.server, true);
      if (task.signal.aborted || !projects.ok) return false;
      projectID = findProjectID(group, projects.value);
    }
    const ids = await listRootSessionIDs(group, projectID);
    if (task.signal.aborted || !ids) return false;
    let failed = false;
    for (const id of ids) {
      if (task.signal.aborted) return false;
      const res = await api.deleteSession(group.server, id);
      if (task.signal.aborted) return false;
      if (!res.ok && res.status !== NOT_FOUND) {
        failed = true;
        continue;
      }
      store.remove(group.server, id);
    }
    if (failed) return false;
    if (!projectID) return true;
    const worktrees = await api.listWorktrees(group.server, projectID);
    if (task.signal.aborted || !worktrees.ok) return false;
    const root = pathKey(group.directory);
    for (const worktree of worktrees.value) {
      if (task.signal.aborted) return false;
      if (!worktree.strategy || pathKey(worktree.directory) === root) continue;
      const res = await api.removeWorktree(group.server, projectID, worktree.directory);
      if (!res.ok && res.status !== NOT_FOUND) failed = true;
    }
    return !failed;
  }

  async function changeSession(entry: Entry, action: "archive" | "delete"): Promise<void> {
    if (busy) return;
    const token = epoch;
    const failure = action === "archive" ? "archiveFailed" : "deleteFailed";
    update({ busy: { key: entry.key, action } });
    if (action === "delete") {
      const confirmed = await confirm({
        title: I18n.T("deleteTitle"),
        body: I18n.T("deleteDescription", { title: entry.session.title || I18n.T("untitled") }),
        confirmLabel: I18n.T("delete"),
      });
      if (token !== epoch) return;
      if (!confirmed) {
        update({});
        return;
      }
    }
    if (!isServerAvailable(Servers, entry.server)) {
      fail(entry.key, failure);
      return;
    }
    const res =
      action === "archive"
        ? await api.archiveSession(entry.server, entry.session.id)
        : await api.deleteSession(entry.server, entry.session.id);
    if (res.ok && !task.signal.aborted) store.remove(entry.server, entry.session.id);
    if (token !== epoch) return;
    if (!res.ok) {
      fail(entry.key, failure);
      return;
    }
    update({});
  }

  function changeHidden(group: ProjectGroup, hidden: boolean): void {
    if (busy) return;
    try {
      prefs.setHidden(group.key, hidden);
      update({});
    } catch {
      fail(group.key, hidden ? "hideProjectFailed" : "restoreProjectFailed");
    }
  }

  return {
    busy: () => busy,
    error: () => error,
    version: () => version,
    locked: () => busy !== undefined,
    writable: (server) => busy === undefined && isServerAvailable(Servers, server),

    async open(entry) {
      if (busy) return;
      const token = epoch;
      update({ busy: { key: entry.key, action: "open" } });
      if (!isServerAvailable(Servers, entry.server)) {
        fail(entry.key, "openFailed");
        return;
      }
      const res = await api.getSession(entry.server, entry.session.id);
      if (res.ok && !task.signal.aborted) store.update(entry.server, res.value);
      if (token !== epoch) return;
      if (!res.ok) {
        fail(entry.key, "openFailed");
        return;
      }
      if (res.value.time.archived !== undefined) {
        fail(entry.key, "archived");
        return;
      }
      if (!Tabs.Open({ server: entry.server, sessionId: res.value.id, focus: true })) {
        fail(entry.key, "openFailed");
        return;
      }
      update({});
      deps.opened();
    },

    create(group) {
      if (busy) return;
      if (
        !isServerAvailable(Servers, group.server) ||
        !Tabs.Open({ server: group.server, directory: group.directory, focus: true })
      ) {
        fail(group.key, "createFailed");
        return;
      }
      update({});
      deps.opened();
    },

    archive: (entry) => changeSession(entry, "archive"),
    remove: (entry) => changeSession(entry, "delete"),
    hideProject: (group) => changeHidden(group, true),
    restoreProject: (group) => changeHidden(group, false),

    async deleteProject(group) {
      if (busy) return;
      const token = epoch;
      update({ busy: { key: group.key, action: "deleteProject" } });
      const confirmed = await confirm({
        title: I18n.T("deleteProjectTitle"),
        body: I18n.T("deleteProjectDescription", { name: group.name }),
        confirmLabel: I18n.T("deleteProject"),
      });
      if (token !== epoch) return;
      if (!confirmed) {
        update({});
        return;
      }
      const deleted = await deleteProjectData(group);
      if (deleted && !task.signal.aborted) prefs.forgetProject(group.key);
      if (token !== epoch) return;
      if (deleted) update({});
      else fail(group.key, "deleteProjectFailed");
    },

    reset() {
      epoch++;
      busy = undefined;
      error = undefined;
      version++;
    },
  };
}
