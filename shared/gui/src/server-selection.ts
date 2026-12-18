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
  /** Monotonic counter for `view.Memo` keys; increments whenever server state or selection changes. */
  version(): number;
  /** Fires whenever the server list, server state, or effective selection changes. */
  readonly changed: Signal<[]>;
}

/**
 * Follows the host's active server for a server-scoped settings page, with a page-local override.
 * Call once during window setup (`plugin.defineWindow`).
 */
export function createServerSelection(ctx: WindowContext): ServerSelection {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const changed = ctx.CreateSignal<[]>();

  let lastSessionId = Sessions.Routed()?.id ?? "";
  let lastCurrentKey = Servers.Current() ?? "";
  let overrideKey: string | undefined;

  function resolveKey(servers: ServerInfo[]): string | undefined {
    const has = (key: string | null | undefined): key is string =>
      typeof key === "string" && key !== "" && servers.some((s) => s.key === key);

    if (has(overrideKey)) return overrideKey;
    const current = Servers.Current();
    if (has(current)) return current;

    return servers.find((s) => s.isLocal)?.key ?? servers[0]?.key;
  }

  let lastEffectiveKey = resolveKey(Servers.List());

  function notify(force: boolean, servers = Servers.List()): void {
    const nextKey = resolveKey(servers);
    if (!force && nextKey === lastEffectiveKey) return;
    lastEffectiveKey = nextKey;
    changed.Fire();
  }

  function syncHost(listChanged: boolean, sessionId = lastSessionId): void {
    if (task.signal.aborted) return;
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
    notify(listChanged, servers);
  }

  Servers.Changed.Connect(() => syncHost(true));
  Server.Connected.Connect(() => syncHost(false));
  Sessions.RoutedChanged.Connect((session) => syncHost(false, session?.id ?? ""));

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
    const info = servers.find((s) => s.key === targetKey);
    if (info === undefined || info.state !== "ready") return false;
    const status = Servers.Health(targetKey);
    return status?.incompatible !== true && status?.healthy !== false;
  }

  return {
    list: () => Servers.List(),
    keys: () => Servers.List().map((s) => s.key),
    selectedKey,
    selected,
    health,
    isReady,
    select(key: string) {
      if (task.signal.aborted || key === "" || !Servers.List().some((s) => s.key === key)) return;
      overrideKey = key;
      notify(false);
    },
    reset() {
      if (task.signal.aborted || overrideKey === undefined) return;
      overrideKey = undefined;
      notify(false);
    },
    version: () => changed.Version(),
    changed,
  };
}
