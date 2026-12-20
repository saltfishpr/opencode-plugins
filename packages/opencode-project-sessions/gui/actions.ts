import {
  isServerAvailable,
  pathKey,
  projectAtCanonical,
  type ActionKind,
  type ActionTarget,
  type Entry,
  type ProjectGroup,
} from "./model";
import type { Prefs } from "./prefs";
import { NOT_FOUND, type ServerApi } from "./server-api";
import type { SessionData } from "./session-data";

export type ActiveOp = {
  readonly target: ActionTarget;
  readonly kind: ActionKind;
  readonly phase: "confirming" | "running";
};

export type ActionError = {
  readonly target: ActionTarget;
  readonly message: string;
};

export type Actions = {
  /** The confirming or running action, kept across dialog close until background work finishes. */
  op(): ActiveOp | undefined;
  /** The last visible error belonging to a session or project row. */
  error(): ActionError | undefined;
  /** True while any action is confirming or running. */
  locked(): boolean;
  open(entry: Entry): void;
  /** Opens a new session draft in the project's directory. */
  create(group: ProjectGroup): void;
  archive(entry: Entry): Promise<void>;
  remove(entry: Entry): Promise<void>;
  hideProject(group: ProjectGroup): void;
  restoreProject(group: ProjectGroup): void;
  /** Deletes every session of the project and force-removes its managed worktrees, after a confirmation. */
  deleteProject(group: ProjectGroup): Promise<void>;
  /** Clears visible error on dialog close while preserving any running op lock. */
  onDialogClosed(): void;
};

const DELETE_CONCURRENCY = 4;

export function createActions(
  ctx: WindowContext,
  deps: {
    api: ServerApi;
    data: SessionData;
    prefs: Prefs;
    isDialogOpen(): boolean;
    notify(): void;
    /** Runs once a session or draft tab took focus. */
    opened(): void;
  },
): Actions {
  const Servers = ctx.GetService("Servers");
  const Tabs = ctx.GetService("Tabs");
  const Dialog = ctx.GetService("Dialog");
  const I18n = ctx.GetService("I18n");
  const Toast = ctx.GetService("Toast");
  const { api, data, prefs } = deps;

  let activeOp: ActiveOp | undefined;
  let error: ActionError | undefined;

  function setState(next: { op?: ActiveOp; error?: ActionError }): void {
    activeOp = next.op;
    error = next.error;
    deps.notify();
  }

  function isSameOp(target: ActionTarget, kind: ActionKind): boolean {
    return activeOp?.target.kind === target.kind && activeOp.target.key === target.key && activeOp.kind === kind;
  }

  function finishFailure(target: ActionTarget, messageKey: string): void {
    const message = I18n.T(messageKey);
    activeOp = undefined;
    if (!deps.isDialogOpen()) {
      Toast.Error(message);
    } else {
      error = { target, message };
    }
    deps.notify();
  }

  function failInline(target: ActionTarget, messageKey: string): void {
    setState({ error: { target, message: I18n.T(messageKey) } });
  }

  async function confirm(spec: DialogConfirmSpec): Promise<boolean> {
    try {
      return await Dialog.ConfirmAsync({ ...spec, cancelLabel: I18n.T("cancel"), destructive: true });
    } catch {
      return false;
    }
  }

  async function deleteProjectData(group: ProjectGroup): Promise<boolean> {
    if (task.signal.aborted || !isServerAvailable(Servers, group.server)) return false;
    let projectID =
      group.projectID ?? projectAtCanonical(group.directory, data.snapshots().get(group.server)?.projects ?? [])?.id;
    if (!projectID) {
      const projects = await api.listProjects(group.server, true);
      if (task.signal.aborted || !projects.ok) return false;
      projectID = projectAtCanonical(group.directory, projects.value)?.id;
    }

    const idSet = new Set<string>();
    // Omitting `archived` returns both active and archived root sessions in one pass.
    const listed = await api.paginateSessions(
      group.server,
      {
        project: projectID,
        directory: projectID ? undefined : group.directory,
      },
      (page) => {
        if (task.signal.aborted) return false;
        for (const session of page.sessions) idSet.add(session.id);
        return true;
      },
    );
    if (task.signal.aborted || !listed.ok) return false;

    const ids = [...idSet];
    let failed = false;
    let nextIndex = 0;
    const workerCount = Math.min(DELETE_CONCURRENCY, ids.length);
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(
        (async () => {
          for (;;) {
            if (task.signal.aborted) return;
            const index = nextIndex++;
            const id = ids[index];
            if (id === undefined) return;
            const res = await api.deleteSession(group.server, id);
            if (task.signal.aborted) return;
            if (!res.ok && res.status !== NOT_FOUND) {
              failed = true;
              continue;
            }
            data.removeSession(group.server, id);
          }
        })(),
      );
    }
    await Promise.all(workers);
    if (task.signal.aborted || failed) return false;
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

  async function changeSession(entry: Entry, kind: "archive" | "delete"): Promise<void> {
    if (activeOp) return;
    const target: ActionTarget = { kind: "session", key: entry.key };
    const failure = kind === "archive" ? "archiveFailed" : "deleteFailed";
    if (kind === "delete") {
      setState({ op: { target, kind, phase: "confirming" } });
      const confirmed = await confirm({
        title: I18n.T("deleteTitle"),
        body: I18n.T("deleteDescription", { title: entry.session.title || I18n.T("untitled") }),
        confirmLabel: I18n.T("delete"),
      });
      if (!confirmed || task.signal.aborted) {
        if (isSameOp(target, kind)) setState({});
        return;
      }
    }
    setState({ op: { target, kind, phase: "running" } });
    if (!isServerAvailable(Servers, entry.server)) {
      finishFailure(target, failure);
      return;
    }
    const res =
      kind === "archive"
        ? await api.archiveSession(entry.server, entry.session.id)
        : await api.deleteSession(entry.server, entry.session.id);
    if (task.signal.aborted) {
      activeOp = undefined;
      return;
    }
    // Treat 404 as already gone so stale ghost rows are removed instead of reporting an error.
    if (res.ok || res.status === NOT_FOUND) {
      data.removeSession(entry.server, entry.session.id);
      setState({});
      return;
    }
    finishFailure(target, failure);
  }

  function changeHidden(group: ProjectGroup, hidden: boolean): void {
    if (activeOp) return;
    const target: ActionTarget = { kind: "project", key: group.key };
    try {
      prefs.setHidden(group.key, hidden);
      setState({});
    } catch {
      failInline(target, hidden ? "hideProjectFailed" : "restoreProjectFailed");
    }
  }

  function openTab(target: ActionTarget, server: string, spec: TabOpenSpec, errorKey: string): void {
    if (activeOp) return;
    if (!isServerAvailable(Servers, server) || !Tabs.Open(spec)) {
      failInline(target, errorKey);
      return;
    }
    setState({});
    deps.opened();
  }

  return {
    op: () => activeOp,
    error: () => error,
    locked: () => activeOp !== undefined,
    open: (entry) =>
      openTab(
        { kind: "session", key: entry.key },
        entry.server,
        { server: entry.server, sessionId: entry.session.id, focus: true },
        "openFailed",
      ),
    create: (group) =>
      openTab(
        { kind: "project", key: group.key },
        group.server,
        { server: group.server, directory: group.directory, focus: true },
        "createFailed",
      ),
    archive: (entry) => changeSession(entry, "archive"),
    remove: (entry) => changeSession(entry, "delete"),
    hideProject: (group) => changeHidden(group, true),
    restoreProject: (group) => changeHidden(group, false),

    async deleteProject(group) {
      if (activeOp) return;
      const target: ActionTarget = { kind: "project", key: group.key };
      setState({ op: { target, kind: "deleteProject", phase: "confirming" } });
      const confirmed = await confirm({
        title: I18n.T("deleteProjectTitle"),
        body: I18n.T("deleteProjectDescription", { name: group.name }),
        confirmLabel: I18n.T("deleteProject"),
      });
      if (!confirmed || task.signal.aborted) {
        if (isSameOp(target, "deleteProject")) setState({});
        return;
      }
      setState({ op: { target, kind: "deleteProject", phase: "running" } });
      const deleted = await deleteProjectData(group);
      if (task.signal.aborted) {
        activeOp = undefined;
        return;
      }
      if (deleted) {
        prefs.forgetProject(group.key);
        setState({});
      } else {
        finishFailure(target, "deleteProjectFailed");
      }
    },

    onDialogClosed() {
      error = undefined;
    },
  };
}
