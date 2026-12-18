import { isRecord, parseProject, parseSession, type ProjectRecord, type SessionRecord } from "./model";

/** A failed request: `status` is the HTTP status, or 0 when nothing answered (offline, timeout, denied capability, or malformed JSON). */
export type ApiFailure = { readonly ok: false; readonly status: number };
export type ApiResult<T> = { readonly ok: true; readonly value: T } | ApiFailure;

export type SessionPage = { readonly sessions: readonly SessionRecord[]; readonly next?: string };

export type SessionQuery = {
  readonly archived: boolean;
  readonly project?: string;
  readonly directory?: string;
  readonly cursor?: string;
};

export type Worktree = { readonly directory: string; readonly strategy?: string };

export type ServerApi = {
  listSessions(server: string, query: SessionQuery): Promise<ApiResult<SessionPage>>;
  listProjects(server: string, archived?: boolean): Promise<ApiResult<readonly ProjectRecord[]>>;
  getSession(server: string, sessionID: string): Promise<ApiResult<SessionRecord>>;
  archiveSession(server: string, sessionID: string): Promise<ApiResult<void>>;
  deleteSession(server: string, sessionID: string): Promise<ApiResult<void>>;
  listWorktrees(server: string, projectID: string): Promise<ApiResult<readonly Worktree[]>>;
  removeWorktree(server: string, projectID: string, directory: string): Promise<ApiResult<void>>;
};

export const NOT_FOUND = 404;
const MALFORMED: ApiFailure = { ok: false, status: 0 };
const PAGE_SIZE = 200;
const TIMEOUT_SECONDS = 15;

function unwrapData(json: unknown): unknown {
  return isRecord(json) && "data" in json ? json.data : json;
}

export function createServerApi(Server: ServerService): ServerApi {
  const encode = (value: string) => Server.EncodeUri(value);

  async function request(
    server: string,
    method: HttpMethod,
    path: string,
    body?: unknown,
  ): Promise<ApiResult<unknown>> {
    try {
      const res = await Server.RequestAsync(method, path, body, { server, timeout: TIMEOUT_SECONDS });
      return res.ok ? { ok: true, value: res.json } : { ok: false, status: res.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  return {
    async listSessions(server, query) {
      // A cursor carries the first page's filters and order but not its page size.
      const params = query.cursor
        ? [`limit=${PAGE_SIZE}`, `cursor=${encode(query.cursor)}`]
        : [
            "parentID=null",
            `archived=${query.archived}`,
            `limit=${PAGE_SIZE}`,
            "order=desc",
            ...(query.project ? [`project=${encode(query.project)}`] : []),
            ...(!query.project && query.directory ? [`directory=${encode(query.directory)}`] : []),
          ];
      const res = await request(server, "GET", `/api/session?${params.join("&")}`);
      if (!res.ok) return res;
      if (!isRecord(res.value) || !Array.isArray(res.value.data)) return MALFORMED;
      const sessions = res.value.data.flatMap((item) => {
        const session = parseSession(item);
        return session ? [session] : [];
      });
      const rawNext = isRecord(res.value.cursor) ? res.value.cursor.next : undefined;
      const next = typeof rawNext === "string" && rawNext !== "" ? rawNext : undefined;
      return { ok: true, value: { sessions, next } };
    },

    async listProjects(server, archived) {
      const res = await request(server, "GET", archived ? "/api/project?archived=true" : "/api/project");
      if (!res.ok) return res;
      const list = unwrapData(res.value);
      if (!Array.isArray(list)) return MALFORMED;
      const projects = list.flatMap((item) => {
        const project = parseProject(item);
        return project ? [project] : [];
      });
      return { ok: true, value: projects };
    },

    async getSession(server, sessionID) {
      const res = await request(server, "GET", `/api/session/${encode(sessionID)}`);
      if (!res.ok) return res;
      const session = parseSession(unwrapData(res.value));
      return session ? { ok: true, value: session } : MALFORMED;
    },

    async archiveSession(server, sessionID) {
      const res = await request(server, "PATCH", `/api/session/${encode(sessionID)}`, { archived: true });
      return res.ok ? { ok: true, value: undefined } : res;
    },

    async deleteSession(server, sessionID) {
      const res = await request(server, "DELETE", `/api/session/${encode(sessionID)}`);
      return res.ok ? { ok: true, value: undefined } : res;
    },

    async listWorktrees(server, projectID) {
      const res = await request(server, "GET", `/api/worktree?projectID=${encode(projectID)}`);
      if (!res.ok) return res;
      const list = unwrapData(res.value);
      if (!Array.isArray(list)) return MALFORMED;
      const worktrees = list.flatMap((item): Worktree[] => {
        if (!isRecord(item)) return [];
        const { directory, strategy } = item;
        if (typeof directory !== "string" || directory === "") return [];
        return [{ directory, strategy: typeof strategy === "string" && strategy !== "" ? strategy : undefined }];
      });
      return { ok: true, value: worktrees };
    },

    async removeWorktree(server, projectID, directory) {
      const res = await request(server, "DELETE", "/api/worktree", { projectID, directory, force: true });
      return res.ok ? { ok: true, value: undefined } : res;
    },
  };
}
