import { entryKey, normalizeServerKey, type SessionRecord } from "./model";

export type SessionStatusLabel = "approval" | "input" | "working";

export type SessionStatusReader = {
  /** The most urgent state of the session as reported by the host, falling back to server timestamps. */
  status(server: string, session: SessionRecord): SessionStatusLabel | undefined;
  start(): void;
  stop(): void;
};

const THROTTLE_SECONDS = 0.25;

export function createSessionStatus(ctx: WindowContext, notify: () => void): SessionStatusReader {
  const Sessions = ctx.GetService("Sessions");

  const seen = new Map<string, string>();
  let connection: Connection | undefined;
  let pending: TaskHandle | undefined;

  // `Sessions.Changed` fires for every streamed delta; only a change in what a row shows counts.
  function onChanged(session: Session): void {
    const signature = `${session.status ?? ""}|${session.busy}`;
    const key = entryKey(normalizeServerKey(session.serverId) ?? "local", session.id);
    if (seen.get(key) === signature) return;
    seen.set(key, signature);
    pending ??= task.delay(THROTTLE_SECONDS, () => {
      pending = undefined;
      notify();
    });
  }

  return {
    status(server, record) {
      const own = Sessions.Get(record.id, server);
      if (own) {
        if (own.status === "waiting-permission") return "approval";
        if (own.status === "waiting-question") return "input";
        if (own.busy || own.status === "busy") return "working";
        return undefined;
      }
      // A session the app does not hold falls back to the timestamps the server reported.
      return (record.time.busy ?? 0) > (record.time.idle ?? 0) ? "working" : undefined;
    },
    start() {
      connection ??= Sessions.Changed.Connect(onChanged);
    },
    stop() {
      connection?.Disconnect();
      connection = undefined;
      pending?.cancel();
      pending = undefined;
      seen.clear();
    },
  };
}
