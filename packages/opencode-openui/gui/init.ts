import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

import { isRecord } from "../shared/guards";
import { PROTOCOL_LIMITS } from "../shared/limits";
import { createCardRenderer, type CardRenderCallbacks, type CardRenderModel } from "./card";
import { normalizeNewlines, type Located } from "./history";
import { createPersistence, sha256 } from "./persistence";
import type { CardSession } from "./session";
import { createWindowSession, type Generation } from "./window-session";

export default plugin.defineWindow((ctx) => {
  const { App, Sessions, Server, Servers, Store, I18n, Dialog, Layout } = ctx.services;
  const storage = createPersistence(App);
  const changed = ctx.CreateSignal();
  const redraw = () => changed.Fire();
  const renderer = createCardRenderer(ctx, redraw);
  const panelSelection = Store.SessionValue<{
    serverId: string;
    key: string;
    sourceRevision: string;
  } | null>("panel", null);
  const session = createWindowSession(ctx.services, storage, redraw, renderer.reset);

  ctx.AddCodeBlock({
    id: "openui",
    languages: ["openui"],
    render(view, props) {
      changed.Version();
      session.refresh(false, false);
      const g = session.active;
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
    onClose: ({ sessionId }) => {
      if (session.active?.route.id === sessionId) renderer.hidePanel();
    },
    render(view, props) {
      changed.Version();
      session.refresh(false, false);
      const active = session.active;
      return props.active && active && active.route.id === props.sessionId ? draw(view, active) : empty();
    },
  });

  const subscriptions = [
    Sessions.RoutedChanged.Connect(() => session.refresh()),
    Sessions.Changed.Connect(() => session.refresh()),
    App.RouteChanged.Connect(() => session.refresh(true)),
    Servers.Changed.Connect(() => session.refresh()),
    Server.Connected.Connect(session.connected),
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
    session.dispose();
    for (const subscription of subscriptions) subscription.Disconnect();
    renderer.dispose();
  });

  function historyChanged(event: ServerEvent<unknown>) {
    const active = session.active;
    if (
      active &&
      event.serverId === active.route.serverId &&
      isRecord(event.data) &&
      event.data.sessionID === active.route.id
    )
      session.refresh(true);
  }

  function draw(view: View, g: Generation, code?: string) {
    const panel = code === undefined;
    const selectedCard = selectedFor(g);
    if (panel && !selectedCard) return empty();
    const source = code ?? "";
    const normalized = normalizeNewlines(source);
    const tooLong = !panel && normalized.length - Number(normalized.endsWith("\n")) > PROTOCOL_LIMITS.sourceChars;
    if (tooLong) return problem(view, source, "openui.tooLong", undefined, false, false);
    session.scan(g);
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

  function drawLocated(view: View, g: Generation, result: Located, panel: boolean, code: string) {
    if (!g.route.online) {
      const card = g.cards.get(result.key);
      if (!card?.document) return problem(view, result.source, "status.offline", undefined, panel);
      return renderCard(view, g, result, card, panel, false, code);
    }
    return renderCard(view, g, result, session.cardFor(g, result), panel, true, code);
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
    const { endpoint, version } = g.route;
    const valid = () => {
      if (
        !session.current(g) ||
        g.route.endpoint !== endpoint ||
        g.route.version !== version ||
        g.cards.get(result.key) !== card
      )
        return false;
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
      onRemember: card.canChangeRemember
        ? (remember) => {
            if (g.historyVerified && valid() && card.revision === revision) card.setRemember(remember, document);
          }
        : undefined,
      stillCurrent: () =>
        g.route.online &&
        !!g.historyVerified &&
        valid() &&
        card.document === document &&
        card.revision === revision &&
        card.phase === "ready",
      onEdit(binding, value) {
        if (g.route.online && g.historyVerified && valid()) card.edit(binding, value, document);
      },
      onOpenPanel() {
        if (!g.route.online || !g.historyVerified || !valid() || g.index?.panel(result.key).kind !== "unique") return;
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
              if (!g.historyVerified || !valid()) return;
              const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("buttons.restoreDefaults"),
                body: I18n.T("errors.restoreConfirm"),
                confirmLabel: I18n.T("buttons.restoreDefaults"),
              });
              if (confirmed && g.historyVerified && valid() && card.revision === revision) card.restoreDefaults();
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
        interactive: online && !!g.historyVerified,
        pendingInputs: card.phase === "pending" ? card.desired : undefined,
        rememberInputs: card.rememberInputs,
        inputTransferNotice: I18n.T("privacy.transfer", {
          server: Servers.List().find((server) => server.key === g.route.serverId)?.name ?? g.route.serverId,
        }),
        notice: failed && card.notice ? I18n.T(card.notice) : undefined,
        diagnostic: failed ? card.diagnostic : undefined,
      },
      callbacks,
    );
  }

  function selectedFor(g: Generation) {
    const selected = panelSelection.Get(g.route.id);
    return selected?.serverId === g.route.serverId ? selected : undefined;
  }

  function unresolved(view: View, g: Generation, source: string, panel: boolean, showSource: boolean) {
    if (!g.route.online) return problem(view, source, "status.offline", undefined, panel, showSource);
    if (g.failed) return problem(view, source, "errors.history", undefined, panel, showSource);
    return loadingCard(panel);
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

  function empty() {
    renderer.hidePanel();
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

  function paint(view: View, model: CardRenderModel, callbacks: CardRenderCallbacks) {
    const version = JSON.stringify([
      changed.Version(),
      model.panel ? renderer.panelRevision : null,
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
});
