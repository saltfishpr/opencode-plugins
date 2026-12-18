import { entryKey, normalizeServerKey, type SessionRecord } from "./model";

export type SessionStatusLabel = "approval" | "input" | "working";

export type SessionStatusReader = {
  /** The most urgent state of the session and its subagent sessions, as far as the app holds them. */
  status(server: string, session: SessionRecord): SessionStatusLabel | undefined;
  start(): void;
  stop(): void;
};

const THROTTLE_SECONDS = 0.25;

export function createSessionStatus(ctx: WindowContext, notify: () => void): SessionStatusReader {
  const Sessions = ctx.GetService("Sessions");

  const seen = new Map<string, string>();
  let children: Map<string, Session[]> | undefined;
  let connection: Connection | undefined;
  let pending: TaskHandle | undefined;

  function childrenOf(server: string, sessionID: string): readonly Session[] {
    if (!children) {
      children = new Map();
      for (const session of Sessions.List({ server: "*" })) {
        if (!session.parentId) continue;
        const key = entryKey(normalizeServerKey(session.serverId) ?? "local", session.parentId);
        const list = children.get(key);
        if (list) list.push(session);
        else children.set(key, [session]);
      }
    }
    return children.get(entryKey(server, sessionID)) ?? [];
  }

  function descendants(server: string, sessionID: string): Session[] {
    const result: Session[] = [];
    const queue = [sessionID];
    const visited = new Set(queue);
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index];
      if (id === undefined) continue;
      for (const child of childrenOf(server, id)) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        result.push(child);
        queue.push(child.id);
      }
    }
    return result;
  }

  // `Sessions.Changed` fires for every streamed delta; only a change in what a row shows counts.
  function onChanged(session: Session): void {
    const signature = `${session.status ?? ""}|${session.busy}|${session.parentId ?? ""}`;
    const key = entryKey(normalizeServerKey(session.serverId) ?? "local", session.id);
    if (seen.get(key) === signature) return;
    seen.set(key, signature);
    pending ??= task.delay(THROTTLE_SECONDS, () => {
      pending = undefined;
      children = undefined;
      notify();
    });
  }

  return {
    status(server, record) {
      const own = Sessions.Get(record.id, server);
      const sessions = own ? [own, ...descendants(server, record.id)] : descendants(server, record.id);
      if (sessions.some((session) => session.status === "waiting-permission")) return "approval";
      if (sessions.some((session) => session.status === "waiting-question")) return "input";
      if (sessions.some((session) => session.busy || session.status === "busy")) return "working";
      // A session the app does not hold falls back to the timestamps the server reported.
      if (!own && (record.time.busy ?? 0) > (record.time.idle ?? 0)) return "working";
      return undefined;
    },
    start() {
      children = undefined;
      connection ??= Sessions.Changed.Connect(onChanged);
    },
    stop() {
      connection?.Disconnect();
      connection = undefined;
      pending?.cancel();
      pending = undefined;
      children = undefined;
      seen.clear();
    },
  };
}
