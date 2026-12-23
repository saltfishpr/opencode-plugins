import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

import { DISPLAY_LIMITS, OPENUI_PROFILE, type EvaluateResponse } from "../shared/display";
import { isRecord } from "../shared/display-guard";
import { createCardRenderer, type CardRenderCallbacks, type CardRenderModel } from "./card";
import { normalizeNewlines, readHistory, type HistoryIndex, type Located } from "./history";
import { createPersistence, sha256 } from "./persistence";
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
interface Generation {
  route: RouteSnapshot;
  cards: Map<string, CardSession>;
  index?: HistoryIndex;
  scanning?: boolean;
  rescan?: boolean;
  scanAttempts?: number;
  scanRetry?: () => void;
  failed?: boolean;
}

export default plugin.defineWindow((ctx) => {
  const { App, Sessions, Server, Servers, Store, I18n, Dialog, Layout } = ctx.services;
  const storage = createPersistence(App);
  const changed = ctx.CreateSignal();
  const renderer = createCardRenderer(ctx, () => changed.Fire());
  const tasks = new TaskScope();
  const evaluations = new Map<string, Promise<EvaluateResponse>>();
  const panelSelection = Store.SessionValue<{
    serverId: string;
    key: string;
    sourceRevision: string;
  } | null>("panel", null);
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
  function generation(route: RouteSnapshot | undefined): Generation | undefined {
    return route && { route, cards: new Map() };
  }
  let active = generation(snapshot());
  function same(a?: RouteSnapshot, b?: RouteSnapshot) {
    return (
      a?.id === b?.id &&
      a?.serverId === b?.serverId &&
      a?.directory === b?.directory &&
      a?.messagesVersion === b?.messagesVersion &&
      a?.online === b?.online &&
      a?.endpoint === b?.endpoint &&
      a?.version === b?.version
    );
  }
  function sameSession(a: RouteSnapshot, b: RouteSnapshot) {
    return a.id === b.id && a.serverId === b.serverId && a.directory === b.directory;
  }
  function refresh(force = false, notify = true) {
    if (disposed) return;
    const next = snapshot();
    if (!next) {
      if (active) {
        tasks.clear();
        active = undefined;
        renderer.reset();
        if (notify) changed.Fire();
      }
      return;
    }
    if (!active || !sameSession(active.route, next)) {
      tasks.clear();
      active = generation(next);
      renderer.reset();
      if (notify) changed.Fire();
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
    if (notify && (force || !same(prev, next))) changed.Fire();
  }
  function current(g: Generation) {
    return !disposed && active === g && same(g.route, snapshot());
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
    const target = g.route;
    const sameTarget = () =>
      g.route.id === target.id &&
      g.route.serverId === target.serverId &&
      g.route.directory === target.directory &&
      g.route.messagesVersion === target.messagesVersion;
    tasks.defer(async () => {
      try {
        const index = await readHistory(Server, target, () => current(g));
        if (current(g) && sameTarget()) {
          g.index = index;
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
          changed.Fire();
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
          { v: 1, profile: OPENUI_PROFILE, source: located.source, inputs },
        );
        evaluations.set(located.key, pending);
        try {
          return await pending;
        } finally {
          if (evaluations.get(located.key) === pending) evaluations.delete(located.key);
        }
      },
      storage,
      changed: () => changed.Fire(),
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
  function paint(view: View, model: CardRenderModel, callbacks: CardRenderCallbacks) {
    const version = JSON.stringify([
      changed.Version(),
      model.key,
      model.source,
      model.phase,
      model.notice,
      model.diagnostic,
      model.interactive,
      I18n.Locale().id,
      view.dark,
    ]);
    return view.Memo(`${model.panel ? "panel" : "inline"}:${model.key}`, version, () =>
      renderer.render(view, model, callbacks),
    );
  }
  function empty() {
    return ui.col({ w: "full", h: "full", pad: 12 }, [
      ui.text(I18n.T("panel.empty"), { role: "status", color: "text-weak", wrap: true }),
    ]);
  }
  function loadingCard(panel = false) {
    const card = ui.col({ fill: "surface-1", border: "border-weak", radius: 8, pad: 10, gap: 8, minW: 0 }, [
      ui.loader({ size: 14, label: I18n.T("placeholder.loading") }),
    ]);
    return panel ? ui.col({ h: "full", w: "full", scrollY: true, pad: 8 }, [card]) : card;
  }
  function problem(view: View, source: string, notice: string, diagnostic?: string, panel = false, showSource = true) {
    return paint(
      view,
      {
        key: `problem:${panel ? "panel:" : ""}${sha256(source)}`,
        source: showSource ? source : "",
        panel,
        phase: "failed",
        interactive: false,
        notice: I18n.T(notice),
        diagnostic,
      },
      {},
    );
  }
  function selectedFor(g: Generation) {
    const selected = panelSelection.Get(g.route.id);
    return selected?.serverId === g.route.serverId ? selected : undefined;
  }
  function renderCard(
    view: View,
    g: Generation,
    result: Located,
    card: CardSession,
    panel: boolean,
    online: boolean,
    code: string,
  ) {
    const { document, revision } = card;
    const valid = () => {
      if (!current(g) || g.cards.get(result.key) !== card) return false;
      const match = panel ? g.index?.panel(result.key) : g.index?.inline(code);
      return (
        match?.kind === "unique" &&
        match.key === result.key &&
        match.source === result.source &&
        (!panel || selectedFor(g)?.key === result.key)
      );
    };
    const phase = card.viewPhase;
    const failed = phase === "failed";
    const callbacks: CardRenderCallbacks = {
      onEdit(binding, value) {
        if (g.route.online && valid()) card.edit(binding, value, document);
      },
      onOpenPanel() {
        if (!g.route.online || !valid() || g.index?.panel(result.key).kind !== "unique") return;
        panelSelection.Set(g.route.id, {
          serverId: g.route.serverId,
          key: result.key,
          sourceRevision: card.sourceRevision,
        });
        Layout.OpenPanel("openui", { sessionId: g.route.id });
        changed.Fire();
      },
      onRestore:
        failed && card.restoreOffered
          ? async () => {
              if (!valid()) return;
              const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("buttons.restoreDefaults"),
                body: I18n.T("errors.restoreConfirm"),
                confirmLabel: I18n.T("buttons.restoreDefaults"),
              });
              if (confirmed && valid() && card.revision === revision) card.restoreDefaults();
            }
          : undefined,
    };
    return paint(
      view,
      {
        key: result.key,
        source: result.source,
        document,
        panel,
        phase,
        interactive: online,
        pendingInputs: card.phase === "pending" ? card.desired : undefined,
        notice: failed && card.notice ? I18n.T(card.notice) : undefined,
        diagnostic: failed ? card.diagnostic : undefined,
      },
      callbacks,
    );
  }
  function unresolved(view: View, g: Generation, source: string, panel: boolean, showSource: boolean) {
    if (!g.route.online) return problem(view, source, "status.offline", undefined, panel, showSource);
    if (g.failed) return problem(view, source, "errors.history", undefined, panel, showSource);
    return loadingCard(panel);
  }
  function drawLocated(view: View, g: Generation, result: Located, panel: boolean, code: string) {
    if (!g.route.online) {
      const card = g.cards.get(result.key);
      if (!card?.document) return problem(view, result.source, "status.offline", undefined, panel);
      return renderCard(view, g, result, card, panel, false, code);
    }
    return renderCard(view, g, result, cardFor(g, result), panel, true, code);
  }
  function draw(view: View, g: Generation, code?: string) {
    const panel = code === undefined;
    const selectedCard = selectedFor(g);
    if (panel && !selectedCard) return empty();
    const source = code ?? "";
    const normalized = normalizeNewlines(source);
    const tooLong = !panel && normalized.length - Number(normalized.endsWith("\n")) > DISPLAY_LIMITS.sourceChars;
    if (tooLong) return problem(view, source, "openui.tooLong", undefined, false, false);
    scan(g);
    if (panel) {
      if (!g.index) return unresolved(view, g, "", true, false);
      const result = g.index.panel(selectedCard!.key);
      if (!result || result.kind !== "unique" || sha256(result.source) !== selectedCard!.sourceRevision) return empty();
      return drawLocated(view, g, result, true, result.source);
    }
    if (!g.index) return unresolved(view, g, source, false, true);
    const result = g.index.inline(source);
    if (!result || result.kind !== "unique") return null;
    return drawLocated(view, g, result, false, source);
  }
  ctx.AddCodeBlock({
    id: "openui",
    languages: ["openui"],
    render(view, props) {
      changed.Version();
      refresh(false, false);
      const g = active;
      if (!g || g.route.id !== props.sessionId) return null;
      if (props.streaming) return loadingCard();
      return draw(view, g, props.code);
    },
  });
  ctx.AddPanel({
    id: "openui",
    title: I18n.T("panel.title"),
    description: I18n.T("panel.description"),
    icon: "layout-right",
    order: 60,
    width: 440,
    pane: "side",
    mobile: { title: I18n.T("panel.title"), order: 60, kind: "menu" },
    render(view, props) {
      changed.Version();
      refresh(false, false);
      return props.active && active && active.route.id === props.sessionId ? draw(view, active) : empty();
    },
  });
  function historyChanged(event: ServerEvent<unknown>) {
    if (
      active &&
      event.serverId === active.route.serverId &&
      isRecord(event.data) &&
      event.data.sessionID === active.route.id
    )
      refresh(true);
  }
  const subscriptions = [
    Sessions.RoutedChanged.Connect(() => refresh()),
    Sessions.Changed.Connect(() => refresh()),
    App.RouteChanged.Connect(() => refresh(true)),
    Servers.Changed.Connect(() => refresh()),
    Server.Connected.Connect((online) => {
      connection = { server: Servers.Current(), online };
      refresh(true);
    }),
    Server.OnEvent("session.message.content.updated").Connect(historyChanged),
    Server.OnEvent("session.revert.").Connect(historyChanged),
    Server.OnEvent<unknown>("session.deleted", { server: "*" }).Connect(async (event) => {
      if (
        event.type !== "session.deleted" ||
        !event.serverId ||
        !isRecord(event.data) ||
        typeof event.data.sessionID !== "string" ||
        !event.data.sessionID
      )
        return;
      if (panelSelection.Get(event.data.sessionID)?.serverId === event.serverId)
        panelSelection.Set(event.data.sessionID, null);
      historyChanged(event);
      await storage.removeSession(event.serverId, event.data.sessionID);
    }),
  ];
  ctx.Disposing.Connect(() => {
    disposed = true;
    if (active) for (const card of active.cards.values()) card.dispose();
    active = undefined;
    for (const subscription of subscriptions) subscription.Disconnect();
    tasks.clear();
    renderer.dispose();
  });
});
