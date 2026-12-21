import type { Balance, QuotaSnapshot, QuotaWindow } from "../src/rpc";
import { rpcReadQuota } from "./rpc-client";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const FAILURE_RETRY_DELAY_MS = 60_000;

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

const INDICATOR_TEXT_STYLE: UiTextProps = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 20,
  tracking: -0.04,
  color: "text-faint",
});

interface TriggerButtonProps {
  readonly key: string;
  readonly label: string;
  readonly onPress: UiHandler;
}

type TriggerView =
  | { readonly kind: "retrying"; readonly displayText: string }
  | {
      readonly kind: "window";
      readonly displayText: string;
      readonly window: QuotaWindow;
      readonly stale: boolean;
    }
  | { readonly kind: "icon"; readonly stale: boolean }
  | { readonly kind: "button"; readonly displayText: string; readonly stale: boolean };

function resolveTrigger(input: {
  readonly compact: boolean;
  readonly displayText: string;
  readonly failed: boolean;
  readonly retrying: boolean;
  readonly window: QuotaWindow | undefined;
}): TriggerView {
  if (input.retrying) return { kind: "retrying", displayText: input.displayText };
  if (input.window) {
    return { kind: "window", displayText: input.displayText, window: input.window, stale: input.failed };
  }
  if (input.compact) return { kind: "icon", stale: input.failed };
  return { kind: "button", displayText: input.displayText, stale: input.failed };
}

function renderTrigger(
  trigger: TriggerView,
  compact: boolean,
  staleLabel: string,
  buttonProps: TriggerButtonProps,
): UiNode {
  if (trigger.kind === "retrying") {
    return ui.row(TRIGGER_ROW_STYLE, buttonProps, [
      ui.icon("refresh", { size: 16, color: "icon-weak", spin: true }),
      !compact && ui.text(trigger.displayText, INDICATOR_TEXT_STYLE),
    ]);
  }
  if (trigger.kind === "window") {
    return ui.row(TRIGGER_ROW_STYLE, buttonProps, [
      trigger.stale
        ? compact
          ? ui.icon("warning", { size: 14, color: "status-warning", help: staleLabel })
          : ui.badge({ text: staleLabel, variant: "warning", icon: "warning" })
        : null,
      ui.progressCircle({
        appearance: "compact",
        size: 16,
        strokeWidth: 1.5,
        percentage: trigger.window.remaining,
      }),
      !compact &&
        ui.metric({
          value: trigger.window.remaining,
          text: trigger.displayText,
          animate: false,
          ...INDICATOR_TEXT_STYLE,
        }),
    ]);
  }
  const icon: IconName = trigger.stale ? "warning" : "credit-card";
  if (trigger.kind === "icon") {
    return ui.iconButton({ ...buttonProps, icon, variant: "ghost-muted" });
  }
  return ui.button({
    ...buttonProps,
    icon,
    variant: "ghost-muted",
    size: "normal",
    text: trigger.displayText,
  });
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
  let retrying = false;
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
    retrying = false;
    busy = false;
    if (target !== null) timerHandle = task.defer(fetchQuota, target, seq);
  }

  async function fetchQuota(target: Target, seq: number): Promise<void> {
    if (task.signal.aborted || busy || seq !== requestSeq) return;
    timerHandle = null;
    busy = true;
    const opts: ServerRequestOptions = { server: target.server };
    if (target.directory) opts.directory = target.directory;
    const res = await rpcReadQuota(Server, { providerID: target.providerID }, opts);
    if (task.signal.aborted || seq !== requestSeq) return;
    busy = false;

    const previousSnapshot = snapshot;
    const previousFailure = failed;
    const wasRetrying = retrying;
    retrying = false;
    let delayMs: number | undefined;
    if (res.ok) {
      snapshot = res.output.quota;
      failed = undefined;
      delayMs = res.output.refreshAfterMs ?? undefined;
    } else if (res.kind === "unsupported") {
      snapshot = null;
      failed = undefined;
      delayMs = undefined;
    } else {
      // Keep the last successful snapshot so a transient failure only marks the value as stale.
      failed = res.error;
      delayMs = FAILURE_RETRY_DELAY_MS;
    }
    if (previousSnapshot !== snapshot || previousFailure !== failed || wasRetrying) changed.Fire();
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

  function formatBalance(balance: Balance): string {
    return I18n.Number(balance.remaining, { style: "currency", currency: balance.currency });
  }

  function handlePress(): void {
    if (failed) {
      if (activeTarget) {
        cancelTimer();
        retrying = true;
        changed.Fire();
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
      if (snapshot?.mode === "balance" && visibleBalance) {
        displayText = formatBalance(visibleBalance);
      } else if (snapshot?.mode === "subscription" && visibleWindow) {
        // Floor before passing to `I18n.Number(..., { style: "percent" })` so 99.6% never rounds up to 100%.
        const percentText = I18n.Number(Math.floor(visibleWindow.remaining) / 100, { style: "percent" });
        displayText = `${I18n.T(visibleWindow.label)} ${percentText}`;
      } else if (failed) {
        displayText = "!";
      }
      if (!displayText) return null;

      const localeId = I18n.Locale().id;
      const memoVersion = [
        targetKey,
        props.sessionId,
        !!props.compact,
        displayText,
        failed ?? "",
        retrying ? "retrying" : "",
        visibleWindow?.remaining ?? "",
        visibleWindow?.resetsAt ?? "",
        selectionStore.Version(),
        localeId,
        Theme.Current().id,
        view.dark ? "dark" : "light",
      ].join("|");

      return view.Memo("quota-indicator", memoVersion, () => {
        const lines: TooltipLine[] = [];
        if (snapshot && (visibleWindow || visibleBalance)) {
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

        const trigger = renderTrigger(
          resolveTrigger({
            compact: !!props.compact,
            displayText,
            failed: failed !== undefined,
            retrying,
            window: visibleWindow,
          }),
          !!props.compact,
          I18n.T("stale"),
          buttonProps,
        );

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
