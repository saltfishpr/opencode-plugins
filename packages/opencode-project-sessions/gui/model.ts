export type SessionRecord = {
  readonly id: string;
  readonly parentID?: string;
  readonly projectID?: string;
  readonly title?: string;
  readonly directory: string;
  readonly time: {
    readonly created: number;
    readonly busy?: number;
    readonly idle?: number;
    readonly archived?: number;
  };
};

export type ProjectRecord = {
  readonly id: string;
  readonly canonical: string;
  readonly sandboxes: readonly string[];
  readonly name?: string;
};

export type Snapshot = {
  readonly sessions: readonly SessionRecord[];
  readonly projects: readonly ProjectRecord[];
};

export type Entry = {
  readonly key: string;
  readonly server: string;
  readonly session: SessionRecord;
};

export type ProjectGroup = {
  readonly key: string;
  readonly server: string;
  readonly directory: string;
  readonly name: string;
  readonly projectID?: string;
  readonly entries: readonly Entry[];
};

export type ActionTarget =
  { readonly kind: "session"; readonly key: string } | { readonly kind: "project"; readonly key: string };

export type ActionKind = "archive" | "delete" | "deleteProject";

/** The root session the window shows, resolved through subagent parents. */
export type CurrentSession = {
  readonly server: string;
  readonly id: string;
  readonly directory: string;
  readonly projectID?: string;
};

export const GLOBAL_PROJECT = "global";
const MAX_PARENT_DEPTH = 32;

export function isServerReady(info: ServerInfo | undefined, health: ServerHealth | null | undefined): boolean {
  return info?.state === "ready" && health?.healthy !== false && health?.incompatible !== true;
}

export function isServerAvailable(Servers: ServersService, key: string): boolean {
  return isServerReady(
    Servers.List().find((item) => item.key === key),
    Servers.Health(key),
  );
}

/** Server keys as `ServerInfo.key` names them; some event sources still call the app's own server `sidecar`. */
export function normalizeServerKey(value: unknown): string | undefined {
  if (value === "sidecar") return "local";
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Narrow guard for plain JSON-like objects (non-null, non-array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function optionalTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Reads a `Session.Info` JSON object from the server, or `undefined` when it lacks the fields the navigator needs. */
export function parseSession(raw: unknown): SessionRecord | undefined {
  if (!isRecord(raw) || !isRecord(raw.time) || !isRecord(raw.location)) return undefined;
  const id = optionalString(raw.id);
  const directory = optionalString(raw.location.directory);
  const created = optionalTime(raw.time.created);
  if (!id || !directory || created === undefined) return undefined;
  return {
    id,
    parentID: optionalString(raw.parentID),
    projectID: optionalString(raw.projectID),
    title: optionalString(raw.title),
    directory,
    time: {
      created,
      busy: optionalTime(raw.time.busy),
      idle: optionalTime(raw.time.idle),
      archived: optionalTime(raw.time.archived),
    },
  };
}

/** Reads a `Project.Info` JSON object from the server, or `undefined` when it is malformed. */
export function parseProject(raw: unknown): ProjectRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const id = optionalString(raw.id);
  const canonical = optionalString(raw.canonical);
  if (!id || !canonical) return undefined;
  const sandboxes = Array.isArray(raw.sandboxes)
    ? raw.sandboxes.filter((item): item is string => typeof item === "string" && item !== "")
    : [];
  return { id, canonical, sandboxes, name: optionalString(raw.name) };
}

/** Only unarchived root sessions are listed; subagent sessions belong to their root. */
export function isListed(session: SessionRecord): boolean {
  return !session.parentID && session.time.archived === undefined;
}

export function sessionActivityTime(session: SessionRecord): number {
  return Math.max(session.time.busy ?? 0, session.time.idle ?? 0, session.time.created);
}

export function pathKey(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  return /^[a-z]:(?:\/|$)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

export function groupKey(server: string, directory: string): string {
  return `${server}\0${pathKey(directory)}`;
}

/** Splits a key from `groupKey` back into its server and normalized directory, or `undefined` when malformed. */
export function splitGroupKey(key: string): { readonly server: string; readonly directory: string } | undefined {
  const separator = key.indexOf("\0");
  if (separator <= 0 || separator === key.length - 1) return undefined;
  return { server: key.slice(0, separator), directory: key.slice(separator + 1) };
}

export function entryKey(server: string, sessionID: string): string {
  return `${server}\0${sessionID}`;
}

export function resolveCurrentSession(Sessions: SessionsService, App: AppService): CurrentSession | undefined {
  const routed = Sessions.Routed();
  if (routed) {
    const server = normalizeServerKey(routed.serverId) ?? "local";
    let id = routed.id;
    let directory = routed.directory;
    let projectID = routed.projectId;
    let parent = routed.parentId;
    for (let depth = 0; parent && depth < MAX_PARENT_DEPTH; depth++) {
      id = parent;
      const ancestor = Sessions.Get(parent, server);
      if (!ancestor) break;
      directory = ancestor.directory;
      projectID = ancestor.projectId;
      parent = ancestor.parentId;
    }
    return { server, id, directory, projectID };
  }
  const route = App.Route();
  if ((route.kind === "draft" || route.kind === "home") && route.server && route.directory) {
    return {
      server: normalizeServerKey(route.server) ?? "local",
      id: "",
      directory: route.directory,
      projectID: undefined,
    };
  }
  return undefined;
}

/** Monotonic integer bucket matching the relative-time label boundaries (now / minutes / hours / days). */
export function ageBucket(now: number, timestamp: number): number {
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (minutes === 0) return 0;
  if (minutes < 60) return minutes;
  if (minutes < 1440) return 60 + Math.floor(minutes / 60);
  return 84 + Math.floor(minutes / 1440);
}

/** Finds the non-global project whose canonical root matches `directory`. */
export function projectAtCanonical(directory: string, projects: readonly ProjectRecord[]): ProjectRecord | undefined {
  const key = pathKey(directory);
  return projects.find((project) => project.id !== GLOBAL_PROJECT && pathKey(project.canonical) === key);
}

function projectAtDirectory(project: ProjectRecord, directory: string): boolean {
  return (
    project.id !== GLOBAL_PROJECT &&
    [project.canonical, ...project.sandboxes].some((root) => pathKey(root) === directory)
  );
}

function projectMatchDepth(project: ProjectRecord, directory: string): number {
  if (project.id === GLOBAL_PROJECT) return -1;
  let depth = -1;
  for (const root of [project.canonical, ...project.sandboxes]) {
    const key = pathKey(root);
    if (key !== "/" && (directory === key || directory.startsWith(`${key}/`))) {
      depth = Math.max(depth, key.length);
    }
  }
  return depth;
}

/**
 * Resolves a location to the same project OpenCode Desktop assigns it to: an exact project root
 * or sandbox first, then the location's project ID, then the longest containing project root.
 * The global project never claims unrelated non-Git directories, so those stay separate per directory.
 */
export function projectForLocation(
  directory: string,
  projectID: string | undefined,
  projects: readonly ProjectRecord[],
): ProjectRecord | undefined {
  const key = pathKey(directory);
  const exact =
    projects.find((project) => project.id === projectID && projectAtDirectory(project, key)) ??
    projects.find((project) => projectAtDirectory(project, key));
  if (exact) return exact;
  const own = projects.find((project) => project.id === projectID && project.id !== GLOBAL_PROJECT);
  if (own) return own;
  return projects
    .map((project) => ({ project, depth: projectMatchDepth(project, key) }))
    .filter((item) => item.depth >= 0)
    .sort((a, b) => b.depth - a.depth)[0]?.project;
}

export function directoryName(directory: string): string {
  return pathKey(directory).split("/").at(-1) || directory;
}

export function groupSessions(snapshots: ReadonlyMap<string, Snapshot>): ProjectGroup[] {
  const groups = new Map<string, Omit<ProjectGroup, "entries"> & { entries: Entry[] }>();
  for (const [server, snapshot] of snapshots) {
    for (const session of snapshot.sessions) {
      if (!isListed(session)) continue;
      const project = projectForLocation(session.directory, session.projectID, snapshot.projects);
      const directory = project?.canonical ?? session.directory;
      const key = groupKey(server, directory);
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          server,
          directory,
          name: project?.name || directoryName(directory),
          projectID: project?.id,
          entries: [],
        };
        groups.set(key, group);
      }
      group.entries.push({ key: entryKey(server, session.id), server, session });
    }
  }
  return [...groups.values()];
}
