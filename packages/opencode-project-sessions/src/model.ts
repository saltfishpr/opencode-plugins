import type { ProjectListOutput, SessionInfo } from "@opencode/client";

export type Snapshot = {
  sessions: SessionInfo[];
  projects: ProjectListOutput;
};

export type Entry = {
  key: string;
  server: string;
  session: SessionInfo;
};

export type ProjectGroup = {
  key: string;
  server: string;
  directory: string;
  name: string;
  projectID?: string;
  entries: Entry[];
};

export function sessionActivityTime(session: SessionInfo) {
  return Math.max(session.time.busy ?? 0, session.time.idle ?? 0, session.time.created);
}

export function pathKey(path: string) {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function projectAtDirectory(project: ProjectListOutput[number], directory: string) {
  return (
    project.id !== "global" && [project.canonical, ...project.sandboxes].some((root) => pathKey(root) === directory)
  );
}

function projectContains(project: ProjectListOutput[number], directory: string) {
  const key = pathKey(project.canonical);
  return key !== "/" && directory.startsWith(`${key}/`);
}

// Resolves a session to the same project OpenCode Desktop assigns it to: an exact project root
// or sandbox first, then the session's project ID, then the longest containing project root.
// The global project never claims unrelated non-Git directories, so those stay separate per directory.
export function projectForSession(session: SessionInfo, projects: ProjectListOutput) {
  const directory = pathKey(session.location.directory);
  const exact =
    projects.find((project) => project.id === session.projectID && projectAtDirectory(project, directory)) ??
    projects.find((project) => projectAtDirectory(project, directory));
  if (exact) return exact;
  const own = projects.find((project) => project.id === session.projectID && project.id !== "global");
  if (own) return own;
  return projects
    .filter((project) => project.id !== "global" && projectContains(project, directory))
    .sort((a, b) => pathKey(b.canonical).length - pathKey(a.canonical).length)[0];
}

export function groupSessions(snapshots: Record<string, Snapshot>) {
  const groups = new Map<string, ProjectGroup>();
  for (const [server, snapshot] of Object.entries(snapshots)) {
    for (const session of snapshot.sessions) {
      if (session.parentID || session.time.archived !== undefined) continue;
      const project = projectForSession(session, snapshot.projects);
      const directory = project?.canonical ?? session.location.directory;
      const key = `${server}\0${pathKey(directory)}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          server,
          directory,
          name: project?.name || pathKey(directory).split("/").at(-1) || directory,
          projectID: project?.id,
          entries: [],
        };
        groups.set(key, group);
      }
      group.entries.push({ key: `${server}\0${session.id}`, server, session });
    }
  }
  return [...groups.values()];
}
