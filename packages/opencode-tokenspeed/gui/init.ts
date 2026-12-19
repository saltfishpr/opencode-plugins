import { displayRate, SpeedTracker, type SpeedSnapshot } from "../src/speed";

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

// `task.delay` expects seconds (0.5 s = 500 ms).
const TICK_INTERVAL_SECONDS = 0.5;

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
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const changed = ctx.CreateSignal();

  const trackers = new Map<string, SpeedTracker>();
  const snapshots = new Map<string, Map<string, SpeedSnapshot>>();
  let routed = Sessions.Routed();
  let tickHandle: TaskHandle | null = null;

  function routedSnapshot(): SpeedSnapshot | undefined {
    return routed ? snapshots.get(routed.serverId)?.get(routed.id) : undefined;
  }

  function updateSnapshot(serverId: string, sessionId: string, next: SpeedSnapshot): void {
    let sessions = snapshots.get(serverId);
    const prev = sessions?.get(sessionId);
    if (next.busy) {
      if (!sessions) {
        sessions = new Map();
        snapshots.set(serverId, sessions);
      }
      sessions.set(sessionId, next);
    } else {
      sessions?.delete(sessionId);
      if (sessions?.size === 0) snapshots.delete(serverId);
    }
    if (routed?.serverId !== serverId || routed.id !== sessionId) return;
    const visibleChange = next.busy
      ? !prev || Math.round(displayRate(prev)) !== Math.round(displayRate(next)) || prev.ttft !== next.ttft
      : prev !== undefined;
    if (visibleChange) changed.Fire();
  }

  function hasStreaming(): boolean {
    for (const serverMap of snapshots.values()) {
      for (const snap of serverMap.values()) {
        if (snap.speed > 0) return true;
      }
    }
    return false;
  }

  function scheduleTick(): void {
    if (task.signal.aborted || tickHandle !== null) return;
    tickHandle = task.delay(TICK_INTERVAL_SECONDS, () => {
      tickHandle = null;
      if (task.signal.aborted) return;
      const now = Date.now();
      for (const [serverId, tracker] of trackers) {
        for (const sessionID of tracker.tick(now)) {
          updateSnapshot(serverId, sessionID, tracker.snapshot(sessionID));
        }
      }
      if (hasStreaming()) scheduleTick();
    });
  }

  function handleEvent(event: ServerEvent): void {
    if (task.signal.aborted) return;
    const serverId = event.serverId || "local";
    let tracker = trackers.get(serverId);
    if (!tracker) {
      tracker = new SpeedTracker();
      trackers.set(serverId, tracker);
    }
    const sessionID = tracker.onEvent(event);
    if (!sessionID) return;

    const next = tracker.snapshot(sessionID);
    if (next.speed > 0) scheduleTick();
    updateSnapshot(serverId, sessionID, next);
  }

  function clearServerState(serverId: string): void {
    const wasVisible = routed?.serverId === serverId && snapshots.get(serverId)?.has(routed.id);
    trackers.delete(serverId);
    snapshots.delete(serverId);
    if (!hasStreaming() && tickHandle !== null) {
      tickHandle.cancel();
      tickHandle = null;
    }
    if (wasVisible) changed.Fire();
  }

  for (const prefix of EVENT_PREFIXES) {
    Server.OnEvent(prefix, { server: "*" }).Connect(handleEvent);
  }

  function updateRoute(session: Session | null | undefined): void {
    const previous = routedSnapshot();
    routed = session ?? null;
    if (routedSnapshot() !== previous) changed.Fire();
  }

  Sessions.RoutedChanged.Connect(updateRoute);

  Server.Connected.Connect((connected) => {
    if (task.signal.aborted) return;
    updateRoute(Sessions.Routed());
    if (!connected) clearServerState(Servers.Current() ?? "local");
  });

  Servers.Changed.Connect(() => {
    if (task.signal.aborted) return;
    const listed = new Map<string, ServerInfo>();
    for (const server of Servers.List()) {
      listed.set(server.key, server);
    }
    for (const serverId of trackers.keys()) {
      const info = listed.get(serverId);
      const health = Servers.Health(serverId);
      if (
        info === undefined ||
        info.state === "stopped" ||
        info.state === "failed" ||
        info.state === "incompatible" ||
        health?.healthy === false ||
        health?.incompatible === true
      ) {
        clearServerState(serverId);
      }
    }
  });

  ctx.Disposing.Connect(() => {
    if (tickHandle !== null) {
      tickHandle.cancel();
      tickHandle = null;
    }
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
      const version = `${routed.serverId}:${routed.id}:${speedValue}:${ttftValue}:${localeId}:${Theme.Current().id}:${view.dark}:${!!props.compact}`;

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
                ui.icon("speed-test", INDICATOR_ICON_STYLE),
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
