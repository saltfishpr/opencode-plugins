import type { Balance, QuotaSnapshot, QuotaWindow } from "../src/rpc";
import { rpcReadQuota, type QuotaReadResult } from "./rpc-client";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const CACHE_TTL_MS = 60_000;
const KNOWN_LABELS = new Set(["week", "month", "premium", "chat"]);

interface SelectionState {
  readonly window?: string;
  readonly currency?: string;
}

interface Target {
  readonly key: string;
  readonly server: string;
  readonly directory: string;
  readonly providerID: string;
}

interface TooltipLine {
  readonly text: string;
  readonly kind: "title" | "muted" | "danger";
}

const TRIGGER_ROW_STYLE: UiBoxProps = Object.freeze({
  role: "button",
  h: 28,
  px: 6,
  gap: 8,
  align: "center",
  radius: 6,
  hover: "surface-hover",
  press: "surface-press",
  hoverTransition: "instant",
});

const TOOLTIP_TEXT_BASE: UiTextProps = {
  size: 12,
  tabular: true,
  noWrap: true,
};

const TOOLTIP_LINE_STYLES: Readonly<Record<TooltipLine["kind"], UiTextProps>> = Object.freeze({
  title: Object.freeze({ ...TOOLTIP_TEXT_BASE, weight: "medium", color: "text-chrome" }),
  muted: Object.freeze({ ...TOOLTIP_TEXT_BASE, weight: "regular", color: "text-muted" }),
  danger: Object.freeze({ ...TOOLTIP_TEXT_BASE, weight: "regular", color: "status-danger" }),
});

function failureMessage(error: unknown): string {
  if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const Composer = ctx.GetService("Composer");
  const Store = ctx.GetService("Store");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const changed = ctx.CreateSignal();

  const selectionStore = Store.Value<SelectionState>("selection", {});

  let activeTarget: Target | null = null;
  let connected = Server.IsLive();
  let snapshot: QuotaSnapshot | null = null;
  let failed: string | undefined;
  let busy = false;
  let requestSeq = 0;
  let timerHandle: TaskHandle | null = null;

  function cancelTimer(): void {
    if (timerHandle !== null) {
      timerHandle.cancel();
      timerHandle = null;
    }
  }

  function setTarget(target: Target | null): void {
    cancelTimer();
    const seq = ++requestSeq;
    activeTarget = target;
    snapshot = null;
    failed = undefined;
    busy = false;
    if (target !== null) timerHandle = task.defer(fetchQuota, target, seq);
  }

  async function fetchQuota(target: Target, seq: number): Promise<void> {
    if (task.signal.aborted || busy || seq !== requestSeq) return;
    timerHandle = null;
    busy = true;
    let res: QuotaReadResult;
    try {
      const opts: ServerRequestOptions = { server: target.server };
      if (target.directory) opts.directory = target.directory;
      res = await rpcReadQuota(Server, { providerID: target.providerID }, opts);
    } catch (error) {
      res = { ok: false, error: failureMessage(error) };
    }
    if (task.signal.aborted || seq !== requestSeq) return;
    busy = false;

    const previousSnapshot = snapshot;
    const previousFailure = failed;
    let delayMs: number | undefined = CACHE_TTL_MS;
    if (res.ok) {
      snapshot = res.output;
      failed = undefined;
      const age = snapshot ? Date.now() - snapshot.updatedAt : 0;
      if (age >= 0 && age < CACHE_TTL_MS) {
        delayMs = Math.max(1000, CACHE_TTL_MS - age);
      }
    } else if (res.type === "rpc.unavailable" || res.type === "rpc.method_not_found") {
      snapshot = null;
      failed = undefined;
      delayMs = undefined;
    } else {
      // Keep the last successful snapshot so a transient failure only marks the value as stale.
      failed = res.error;
    }
    if (previousSnapshot !== snapshot || previousFailure !== failed) changed.Fire();
    if (delayMs !== undefined) timerHandle = task.delay(delayMs / 1000, fetchQuota, target, seq);
  }

  function currentSelection(): SelectionState {
    const raw = selectionStore.Get();
    return raw && typeof raw === "object" ? raw : {};
  }

  function pickWindow(quota: QuotaSnapshot | null, selection: SelectionState): QuotaWindow | undefined {
    if (quota?.mode !== "subscription" || quota.windows.length === 0) return undefined;
    return (
      quota.windows.find((item) => item.label === selection.window) ??
      quota.windows.reduce((lowest, item) => (item.remaining < lowest.remaining ? item : lowest))
    );
  }

  function pickBalance(quota: QuotaSnapshot | null, selection: SelectionState): Balance | undefined {
    if (quota?.mode !== "balance" || quota.balances.length === 0) return undefined;
    return quota.balances.find((item) => item.currency === selection.currency) ?? quota.balances[0];
  }

  function localizeWindowLabel(label: string): string {
    return KNOWN_LABELS.has(label) ? I18n.T(label) : label;
  }

  function formatBalance(balance: Balance): string {
    return I18n.Number(balance.remaining, { style: "currency", currency: balance.currency });
  }

  function handlePress(): void {
    if (failed) {
      if (activeTarget) {
        cancelTimer();
        void fetchQuota(activeTarget, requestSeq);
      }
      return;
    }
    const quota = snapshot;
    const selection = currentSelection();
    if (quota?.mode === "balance") {
      if (quota.balances.length > 1) {
        const current = pickBalance(quota, selection);
        const index = quota.balances.findIndex((item) => item.currency === current?.currency);
        const next = quota.balances[(index + 1) % quota.balances.length];
        if (next) {
          selectionStore.Set({ ...selection, currency: next.currency });
        }
      }
      return;
    }
    if (quota?.mode !== "subscription" || quota.windows.length === 0) return;
    const current = pickWindow(quota, selection);
    const index = quota.windows.findIndex((item) => item.label === current?.label);
    const next = quota.windows[(index + 1) % quota.windows.length];
    if (next) {
      selectionStore.Set({ ...selection, window: next.label });
    }
  }

  Sessions.RoutedChanged.Connect((routed) => {
    if (!routed) setTarget(null);
  });
  for (const event of ["credential.switched", "credential.updated", "integration.updated"]) {
    Server.OnEvent(event).Connect(({ serverId }) => {
      if (activeTarget?.server !== serverId) return;
      setTarget(activeTarget);
      changed.Fire();
    });
  }
  Server.Connected.Connect((up) => {
    connected = up;
    setTarget(null);
    changed.Fire();
  });
  selectionStore.Changed.Connect(() => {
    changed.Fire();
  });

  ctx.Disposing.Connect(() => {
    cancelTimer();
    requestSeq += 1;
  });

  ctx.AddSlot({
    id: "indicator",
    at: "session.header",
    // Host built-ins use 10 for the session-context button and 20 for the details summary.
    order: 5,
    render(view, props) {
      if (!props.active) return null;
      const model = Composer.Model();
      if (!connected || !props.sessionId || !model?.providerId) {
        if (activeTarget !== null) setTarget(null);
        return null;
      }

      const session = Sessions.Get(props.sessionId) ?? Sessions.Routed();
      const server = session?.serverId ?? Servers.Current() ?? "local";
      const directory = props.directory || session?.directory || "";
      const targetKey = `${server}\0${directory}\0${model.providerId}`;
      if (activeTarget?.key !== targetKey) {
        setTarget({ key: targetKey, server, directory, providerID: model.providerId });
        return null;
      }

      const selection = currentSelection();
      const visibleWindow = pickWindow(snapshot, selection);
      const visibleBalance = pickBalance(snapshot, selection);

      let displayText = "";
      if (!snapshot) {
        displayText = failed ? "!" : "";
      } else if (snapshot.mode === "balance") {
        displayText = visibleBalance ? formatBalance(visibleBalance) : "";
      } else if (visibleWindow) {
        // Floor before passing to `I18n.Number(..., { style: "percent" })` so 99.6% never rounds up to 100%.
        const percentText = I18n.Number(Math.floor(visibleWindow.remaining) / 100, { style: "percent" });
        displayText = `${localizeWindowLabel(visibleWindow.label)} ${percentText}`;
      }
      if (!displayText) return null;

      const localeId = I18n.Locale().id;
      const memoVersion = [
        targetKey,
        props.sessionId,
        !!props.compact,
        displayText,
        failed ?? "",
        visibleWindow?.remaining ?? "",
        visibleWindow?.resetsAt ?? "",
        selectionStore.Version(),
        localeId,
        Theme.Current().id,
        view.dark ? "dark" : "light",
      ].join("|");

      return view.Memo("quota-indicator", memoVersion, () => {
        const lines: TooltipLine[] = [];
        if (snapshot) {
          lines.push({ text: I18n.T(snapshot.mode === "balance" ? "balance" : "remaining"), kind: "title" });
          lines.push({ text: displayText, kind: "muted" });
          if (visibleWindow?.resetsAt !== undefined) {
            lines.push({
              text: `${I18n.T("resets")} ${I18n.Date(visibleWindow.resetsAt, "dateTime")}`,
              kind: "muted",
            });
          }
        }
        if (failed) {
          lines.push({ text: `${I18n.T("failed")}: ${failed}`, kind: "danger" });
          lines.push({ text: I18n.T("retry"), kind: "muted" });
        }

        const buttonProps = {
          key: `quota-btn-${props.sessionId}`,
          label: lines.map((line) => line.text).join(" - "),
          onPress: view.Handler(handlePress),
        };

        const trigger = visibleWindow
          ? ui.row(TRIGGER_ROW_STYLE, buttonProps, [
              ui.progressCircle({
                appearance: "compact",
                size: 16,
                strokeWidth: 1.5,
                percentage: visibleWindow.remaining,
              }),
              !props.compact &&
                ui.metric({
                  value: visibleWindow.remaining,
                  text: displayText,
                  animate: false,
                  size: 13,
                  weight: "regular",
                  lineHeight: 20,
                  tracking: -0.04,
                  color: "text-faint",
                }),
            ])
          : props.compact
            ? ui.iconButton({ ...buttonProps, icon: failed ? "warning" : "credit-card", variant: "ghost-muted" })
            : ui.button({
                ...buttonProps,
                icon: failed ? "warning" : "credit-card",
                variant: "ghost-muted",
                size: "normal",
                text: displayText,
              });

        const tooltipNodes = lines.map((line) => ui.text(line.text, TOOLTIP_LINE_STYLES[line.kind]));

        return ui.tooltip(
          {
            key: `quota-tip-${props.sessionId}`,
            side: "bottom",
          },
          [trigger, ui.col({ gap: 2 }, tooltipNodes)],
        );
      });
    },
  });
});
