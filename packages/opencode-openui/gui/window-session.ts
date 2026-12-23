import { OPENUI_PROFILE, OPENUI_PROTOCOL_VERSION, type EvaluateResponse } from "../shared/display";
import { readHistory, type HistoryIndex, type Located } from "./history";
import { sha256, type createPersistence } from "./persistence";
import { MAX_RETRIES, retryDelay } from "./retry";
import { evaluate } from "./rpc-client";
import { CardSession } from "./session";
import { TaskScope } from "./task-scope";

interface RouteSnapshot {
  id: string;
  serverId: string;
  directory: string;
  messagesVersion: number;
  online: boolean;
  endpoint?: string;
  version?: string;
}

export interface Generation {
  route: RouteSnapshot;
  cards: Map<string, CardSession>;
  index?: HistoryIndex;
  historyVerified?: boolean;
  scanning?: boolean;
  rescan?: boolean;
  scanAttempts?: number;
  scanRetry?: () => void;
  failed?: boolean;
}

function generation(route: RouteSnapshot | undefined): Generation | undefined {
  return route && { route, cards: new Map() };
}

function sameSession(a: RouteSnapshot, b: RouteSnapshot) {
  return a.id === b.id && a.serverId === b.serverId && a.directory === b.directory;
}

function sameRoute(a: RouteSnapshot, b: RouteSnapshot | undefined) {
  return (
    b !== undefined &&
    sameSession(a, b) &&
    a.messagesVersion === b.messagesVersion &&
    a.online === b.online &&
    a.endpoint === b.endpoint &&
    a.version === b.version
  );
}

export function createWindowSession(
  { App, Sessions, Server, Servers }: Pick<WindowServices, "App" | "Sessions" | "Server" | "Servers">,
  storage: ReturnType<typeof createPersistence>,
  changed: () => void,
  reset: (key?: string) => void,
) {
  const tasks = new TaskScope();
  const evaluations = new Map<string, Promise<EvaluateResponse>>();
  let connection: { server: string | null; online: boolean } | undefined;
  let disposed = false;

  function snapshot(): RouteSnapshot | undefined {
    const route = App.Route(),
      session = Sessions.Routed();
    // App.Route exposes the raw server key (`sidecar` for local); plugin-facing keys use `local`.
    const routeServer = route.server === "sidecar" ? "local" : route.server;
    if (
      !session ||
      route.kind !== "session" ||
      session.id !== route.sessionId ||
      session.serverId !== routeServer ||
      Servers.Current() !== routeServer ||
      (route.directory !== undefined && route.directory !== session.directory)
    )
      return;
    const server = Servers.List().find((server) => server.key === session.serverId);
    const health = Servers.Health(session.serverId);
    return {
      id: session.id,
      serverId: session.serverId,
      directory: session.directory,
      messagesVersion: session.messagesVersion,
      endpoint: Servers.Endpoint(session.serverId)?.url,
      version: server?.version,
      online:
        Server.IsLive() &&
        server?.state === "ready" &&
        health?.healthy !== false &&
        !(connection?.server === session.serverId && !connection.online),
    };
  }

  let active = generation(snapshot());

  function current(g: Generation) {
    return !disposed && active === g && sameRoute(g.route, snapshot());
  }

  function refresh(force = false, notify = true) {
    if (disposed) return;
    const next = snapshot();
    if (!next) {
      if (active) {
        tasks.clear();
        active = undefined;
        reset();
        if (notify) changed();
      }
      return;
    }
    if (!active || !sameSession(active.route, next)) {
      tasks.clear();
      active = generation(next);
      reset();
      if (notify) changed();
      return;
    }
    const g = active;
    const prev = g.route;
    const historyChanged = force || prev.messagesVersion !== next.messagesVersion;
    const onlineRecovered = !prev.online && next.online;
    const serverChanged = prev.version !== next.version || prev.endpoint !== next.endpoint;
    g.route = next;
    if (historyChanged && next.online) {
      g.failed = false;
      g.scanAttempts = 0;
      scan(g, "refresh");
    }
    if (next.online && (onlineRecovered || serverChanged)) {
      retryFailedCards(g);
      if (!historyChanged) {
        g.failed = false;
        g.scanAttempts = 0;
        scan(g, "refresh");
      }
    }
    if (notify && (force || !sameRoute(prev, next))) changed();
  }

  function scheduleScanRetry(g: Generation, attempt: number) {
    g.scanRetry = tasks.delay(retryDelay(attempt), () => {
      g.scanRetry = undefined;
      if (current(g)) scan(g, "refresh");
    });
  }

  function scan(g: Generation, mode: "auto" | "refresh" = "auto") {
    if (!g.route.online) return;
    if (mode === "auto") {
      if (g.scanRetry || g.scanning || g.index || g.failed) return;
    } else {
      g.scanRetry?.();
      g.scanRetry = undefined;
      if (g.scanning) {
        g.rescan = true;
        return;
      }
      g.failed = false;
    }
    g.scanning = true;
    g.historyVerified = false;
    const target = g.route;
    const sameTarget = () => sameSession(g.route, target) && g.route.messagesVersion === target.messagesVersion;
    tasks.defer(async () => {
      try {
        const index = await readHistory(Server, target, () => current(g));
        if (current(g) && sameTarget()) {
          g.index = index;
          g.historyVerified = true;
          for (const [key, card] of g.cards) {
            const match = index.panel(key);
            if (match.kind !== "unique" || match.source !== card.located.source) {
              card.dispose();
              g.cards.delete(key);
              reset(key);
            }
          }
          g.failed = false;
          g.scanAttempts = 0;
        }
      } catch {
        if (current(g) && sameTarget()) {
          const attempts = (g.scanAttempts ?? 0) + 1;
          g.scanAttempts = attempts;
          if (attempts >= MAX_RETRIES) {
            if (!g.index) g.failed = true;
          } else {
            scheduleScanRetry(g, attempts);
          }
        }
      } finally {
        g.scanning = false;
        if (current(g)) {
          changed();
          if (g.rescan) {
            g.rescan = false;
            scan(g, "refresh");
          }
        }
      }
    });
  }

  function retryFailedCards(g: Generation) {
    for (const card of g.cards.values()) {
      if (card.phase === "failed" && card.retryable) tasks.defer(() => card.retryNow());
    }
  }

  function cardFor(g: Generation, located: Located) {
    const existing = g.cards.get(located.key);
    if (existing && existing.sourceRevision === sha256(located.source)) return existing;
    existing?.dispose();
    let card!: CardSession;
    card = new CardSession(located, {
      current: () => current(g) && g.cards.get(located.key) === card,
      evaluate: async (inputs) => {
        const previous = evaluations.get(located.key);
        if (previous) await previous;
        if (!current(g)) throw new Error("stale_session");
        const pending = evaluate(
          Server,
          { server: g.route.serverId, directory: g.route.directory },
          { v: OPENUI_PROTOCOL_VERSION, profile: OPENUI_PROFILE, source: located.source, inputs },
        );
        evaluations.set(located.key, pending);
        try {
          return await pending;
        } finally {
          if (evaluations.get(located.key) === pending) evaluations.delete(located.key);
        }
      },
      storage,
      changed,
      online: () => g.route.online,
      retry: (delaySeconds, run) =>
        tasks.delay(delaySeconds, () => {
          if (current(g) && g.cards.get(located.key) === card) run();
        }),
    });
    g.cards.set(located.key, card);
    tasks.defer(() => card.update());
    return card;
  }

  return {
    get active() {
      return active;
    },
    current,
    refresh,
    scan,
    cardFor,
    connected(online: boolean) {
      connection = { server: Servers.Current(), online };
      refresh(true);
    },
    dispose() {
      disposed = true;
      if (active) for (const card of active.cards.values()) card.dispose();
      active = undefined;
      tasks.clear();
    },
  };
}
