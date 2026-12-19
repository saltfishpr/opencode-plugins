import { isServerReady } from "./server-status";

export interface ServerSelection {
  /** Listed servers from `Servers.List()`. */
  list(): ServerInfo[];
  /** Keys of all listed servers, in host order. */
  keys(): string[];
  /** Selected server key following manual override -> `Servers.Current()` -> local -> first. */
  selectedKey(): string | undefined;
  /** Selected server's `ServerInfo`, if listed. */
  selected(): ServerInfo | undefined;
  /** Latest health check for `key` (defaults to the selected server). */
  health(key?: string): ServerHealth | null;
  /** True when `key` (defaults to the selected server) is ready and compatible for RPC requests. */
  isReady(key?: string): boolean;
  /** Switches to `key` until the routed session changes, the window's active server changes, the server is removed, or `reset()` is called. */
  select(key: string): void;
  /** Clears the manual override so host server resolution applies again. */
  reset(): void;
  /** Monotonic counter for `view.Memo` keys; increments whenever server list, effective selection, or effective availability changes. */
  version(): number;
  /** Fires whenever the server list, effective selection, or effective availability changes. */
  readonly changed: Signal<[]>;
}

/**
 * Follows the host's active server for a server-scoped settings page, with a page-local override.
 * Call once during window setup (`plugin.defineWindow`); host listeners disconnect on `ctx.Disposing`.
 */
export function createServerSelection(ctx: WindowContext): ServerSelection {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const changed = ctx.CreateSignal<[]>();

  let disposed = false;
  let lastSessionId = Sessions.Routed()?.id ?? "";
  let lastCurrentKey = Servers.Current() ?? "";
  let overrideKey: string | undefined;
  let lastSignature = selectedSignature(Servers.List(), resolveKey(Servers.List()));

  function resolveKey(servers: ServerInfo[]): string | undefined {
    const has = (key: string | null | undefined): key is string =>
      typeof key === "string" && key !== "" && servers.some((s) => s.key === key);

    if (has(overrideKey)) return overrideKey;
    const current = Servers.Current();
    if (has(current)) return current;

    return servers.find((s) => s.isLocal)?.key ?? servers[0]?.key;
  }

  function selectedSignature(servers: ServerInfo[], key: string | undefined): string {
    if (key === undefined) return "";
    const server = servers.find((s) => s.key === key);
    if (server === undefined) return key;
    const health = Servers.Health(key);
    return `${key}|${server.state}|${health?.healthy ?? ""}|${health?.incompatible ?? ""}|${health?.checking ?? ""}`;
  }

  function syncChanged(force = false, servers = Servers.List()): void {
    if (disposed || task.signal.aborted) return;
    const nextSignature = selectedSignature(servers, resolveKey(servers));
    if (!force && nextSignature === lastSignature) return;
    lastSignature = nextSignature;
    changed.Fire();
  }

  function syncHost(listChanged: boolean, sessionId = lastSessionId): void {
    if (disposed || task.signal.aborted) return;
    const current = Servers.Current() ?? "";
    const servers = Servers.List();
    if (
      current !== lastCurrentKey ||
      sessionId !== lastSessionId ||
      (overrideKey !== undefined && !servers.some((s) => s.key === overrideKey))
    ) {
      overrideKey = undefined;
    }
    lastCurrentKey = current;
    lastSessionId = sessionId;
    syncChanged(listChanged, servers);
  }

  function selectedKey(): string | undefined {
    return resolveKey(Servers.List());
  }

  function selected(): ServerInfo | undefined {
    const servers = Servers.List();
    const key = resolveKey(servers);
    return key === undefined ? undefined : servers.find((s) => s.key === key);
  }

  function health(key?: string): ServerHealth | null {
    const target = key ?? selectedKey();
    return target === undefined ? null : Servers.Health(target);
  }

  function isReady(key?: string): boolean {
    const servers = Servers.List();
    const targetKey = key ?? resolveKey(servers);
    if (targetKey === undefined) return false;
    const server = servers.find((s) => s.key === targetKey);
    return server !== undefined && isServerReady(server, Servers.Health(targetKey));
  }

  const conns: Connection[] = [
    Servers.Changed.Connect(() => syncHost(true)),
    Server.Connected.Connect(() => syncHost(false)),
    Sessions.RoutedChanged.Connect((session) => syncHost(false, session?.id ?? "")),
  ];

  ctx.Disposing.Connect(() => {
    disposed = true;
    for (const conn of conns) conn.Disconnect();
  });

  return {
    list: () => Servers.List(),
    keys: () => Servers.List().map((s) => s.key),
    selectedKey,
    selected,
    health,
    isReady,
    select(key: string) {
      if (disposed || task.signal.aborted || key === "" || !Servers.List().some((s) => s.key === key)) return;
      overrideKey = key;
      syncChanged();
    },
    reset() {
      if (disposed || task.signal.aborted || overrideKey === undefined) return;
      overrideKey = undefined;
      syncChanged();
    },
    version: () => changed.Version(),
    changed,
  };
}
