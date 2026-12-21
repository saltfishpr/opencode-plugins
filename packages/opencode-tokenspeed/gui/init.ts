import { displayRate, SpeedMonitor, type SpeedSnapshot } from "../src/speed";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const EVENT_PREFIXES = [
  "session.execution.",
  "session.step.started",
  "session.step.first-token",
  "session.step.ended",
  "session.step.failed",
  "session.text.delta",
  "session.reasoning.delta",
  "session.tool.input.delta",
] as const;

const INDICATOR_ROW_STYLE: UiBoxProps = Object.freeze({
  role: "status",
  h: 28,
  px: 6,
  gap: 6,
  align: "center",
  radius: 6,
  hover: "surface-hover",
  hoverTransition: "instant",
});

const INDICATOR_ICON_STYLE: UiIconProps = Object.freeze({
  size: 16,
  color: "icon-weak",
});

const TOOLTIP_TITLE_STYLE: UiTextProps = Object.freeze({
  size: 12,
  weight: "medium",
  color: "text-chrome",
  noWrap: true,
});

const TOOLTIP_META_STYLE: UiTextProps = Object.freeze({
  size: 12,
  weight: "regular",
  color: "text-muted",
  tabular: true,
  noWrap: true,
});

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Servers = ctx.GetService("Servers");
  const App = ctx.GetService("App");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const changed = ctx.CreateSignal();

  let routed = Sessions.Routed() ?? null;
  let lastRoutedKey: string | null = null;

  const monitor = new SpeedMonitor({
    schedule: (delayMs, run) => {
      if (task.signal.aborted) return () => {};
      let cancelled = false;
      const handle = task.delay(delayMs / 1000, () => {
        if (cancelled || task.signal.aborted) return;
        cancelled = true;
        run();
      });
      return () => {
        if (cancelled) return;
        cancelled = true;
        handle.cancel();
      };
    },
    onChange: (serverId, sessionId) => {
      if (routed?.serverId === serverId && routed.id === sessionId) syncRouted();
    },
  });

  function routedSnapshot(): SpeedSnapshot | undefined {
    return routed ? monitor.activeSnapshot(routed.id, routed.serverId) : undefined;
  }

  function syncRouted(): void {
    const snap = routedSnapshot();
    const key =
      routed && snap ? JSON.stringify([routed.serverId, routed.id, Math.round(displayRate(snap)), snap.ttft]) : null;
    if (key === lastRoutedKey) return;
    lastRoutedKey = key;
    changed.Fire();
  }

  function handleEvent(event: ServerEvent): void {
    if (task.signal.aborted) return;
    monitor.ingest(event, event.serverId || "local");
  }

  for (const prefix of EVENT_PREFIXES) {
    Server.OnEvent(prefix, { server: "*" }).Connect(handleEvent);
  }

  function updateRoute(): void {
    routed = Sessions.Routed() ?? null;
    syncRouted();
  }

  App.RouteChanged.Connect(() => updateRoute());
  Sessions.RoutedChanged.Connect(() => updateRoute());

  Server.Connected.Connect((connected) => {
    if (task.signal.aborted) return;
    updateRoute();
    if (!connected) monitor.clearServer(Servers.Current() ?? "local");
  });

  Servers.Changed.Connect(() => {
    if (task.signal.aborted) return;
    const keep = new Set<string>();
    for (const server of Servers.List()) {
      const health = Servers.Health(server.key);
      if (
        server.state === "stopped" ||
        server.state === "failed" ||
        server.state === "incompatible" ||
        health?.healthy === false ||
        health?.incompatible === true
      ) {
        continue;
      }
      keep.add(server.key);
    }
    monitor.pruneServers(keep);
  });

  ctx.Disposing.Connect(() => {
    monitor.dispose();
  });

  ctx.AddSlot({
    id: "indicator",
    at: "session.header",
    // Host built-ins use 10 for the session-context button and 20 for the details summary.
    order: 11,
    render(view, props) {
      if (!props.active || !routed || props.sessionId !== routed.id) return null;
      const snap = routedSnapshot();
      if (!snap) return null;

      const rate = Math.round(displayRate(snap));
      const speedValue = rate > 0 ? String(rate) : "-";
      const ttftValue = snap.ttft != null && snap.ttft > 0 ? `${(snap.ttft / 1000).toFixed(1)}s` : "-";
      const localeId = I18n.Locale().id;
      const version = JSON.stringify([
        routed.serverId,
        routed.id,
        speedValue,
        ttftValue,
        localeId,
        Theme.Current().id,
        view.dark,
        !!props.compact,
      ]);

      return view.Memo("tokenspeed-indicator", version, () => {
        const title = I18n.T("title");
        const rateText = I18n.T("rate", { value: speedValue });
        const ttftText = I18n.T("ttft", { value: ttftValue });
        return ui.tooltip(
          {
            key: `tokenspeed-tip-${props.sessionId}`,
            side: "bottom",
          },
          [
            ui.row(
              INDICATOR_ROW_STYLE,
              {
                key: `tokenspeed-indicator-${props.sessionId}`,
                label: `${title}: ${rateText}, ${ttftText}`,
              },
              [
                ui.icon("zap", INDICATOR_ICON_STYLE),
                !props.compact &&
                  ui.metric({
                    value: rate,
                    text: rateText,
                    animate: false,
                    size: 13,
                    weight: "regular",
                    lineHeight: 20,
                    tracking: -0.04,
                    color: "text-faint",
                    minW: 64,
                  }),
              ],
            ),
            ui.col({ gap: 2 }, [
              ui.text(title, TOOLTIP_TITLE_STYLE),
              ui.text(rateText, TOOLTIP_META_STYLE),
              ui.text(ttftText, TOOLTIP_META_STYLE),
            ]),
          ],
        );
      });
    },
  });
});
