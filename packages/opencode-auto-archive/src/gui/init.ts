import { createServerSelection, renderServerSwitcher } from "@saltfishpr/opencode-shared-gui";

import type { SettingsView } from "../rpc";
import { callAutoArchiveRpc, RpcError } from "./rpc-client";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const VISIBLE_REFRESH_SEC = 60;
const SCANNING_REFRESH_SEC = 2;
const SETTINGS_TIMEOUT_SEC = 10;
const PREVIEW_TIMEOUT_SEC = 60;
const RUN_TIMEOUT_SEC = 120;
const HOT_STATE_VERSION = 1;

const ERROR_TEXT = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "status-danger",
  role: "alert",
  wrap: true,
} as const);

interface LoadState {
  readonly serverKey: string;
  readonly settings?: SettingsView;
  readonly errorKey?: string;
}

type Action = "enabled" | "idleDays" | "runNow";

function rpcErrorKey(error: unknown): "unavailable" | "updatePlugin" | undefined {
  if (error instanceof RpcError) {
    if (error.type === "rpc.unavailable") return "unavailable";
    if (error.type === "rpc.method_not_found") return "updatePlugin";
  }
  return undefined;
}

interface HotStateSnapshot {
  readonly version: typeof HOT_STATE_VERSION;
  readonly serverKey?: string;
  readonly customEditing: boolean;
  readonly daysDirty: boolean;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export default plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const servers = createServerSelection(ctx);
  const rev = ctx.CreateSignal<[]>();
  const daysEditor = ctx.CreateEditor("");

  let pageContribution: Contribution | undefined;
  let lastFetchedAt = 0;
  let refreshTimer: TaskHandle | undefined;
  let lastServerKey: string | undefined = servers.selectedKey();
  let loadState: LoadState | undefined;
  let loading = false;
  let requestSeq = 0;
  const pendingByServer = new Map<string, Action>();
  let actionErrorKey: string | undefined;
  let customEditing = false;
  let lastSyncedDays: string | undefined = daysEditor.Text();

  function stopRefresh(): void {
    refreshTimer?.cancel();
    refreshTimer = undefined;
  }

  function syncDays(text: string, discardDraft = false): void {
    const current = daysEditor.Text();
    const clean = current === lastSyncedDays;
    lastSyncedDays = text;
    if ((clean || discardDraft) && current !== text) daysEditor.SetText(text);
  }

  function currentReadyServerKey(): string | undefined {
    const key = servers.selectedKey();
    if (key === undefined || !servers.isReady(key)) return undefined;
    return key;
  }

  function isCurrent(key: string): boolean {
    return !task.signal.aborted && currentReadyServerKey() === key;
  }

  function currentView(): SettingsView | undefined {
    const key = currentReadyServerKey();
    if (key === undefined || loadState === undefined || loadState.serverKey !== key) return undefined;
    return loadState.settings;
  }

  async function fetchSettings(targetKey: string): Promise<void> {
    if (!isCurrent(targetKey)) return;
    stopRefresh();
    const seq = ++requestSeq;
    loading = true;
    let next: LoadState;
    try {
      const settings = await callAutoArchiveRpc(Server, "getSettings", {}, targetKey, SETTINGS_TIMEOUT_SEC);
      next = { serverKey: targetKey, settings };
    } catch (error) {
      next = { serverKey: targetKey, errorKey: rpcErrorKey(error) ?? "loadFailed" };
    }
    if (task.signal.aborted || seq !== requestSeq) return;
    loading = false;
    if (currentReadyServerKey() !== targetKey) return;
    lastFetchedAt = Date.now();
    const changed = JSON.stringify(next) !== JSON.stringify(loadState);
    loadState = next;
    if (next.settings) syncDays(String(next.settings.idleDays));
    if (next.settings?.status.scanning && !pendingByServer.has(targetKey)) {
      scheduleFetch(targetKey, SCANNING_REFRESH_SEC);
    }
    if (changed) rev.Fire();
  }

  function scheduleFetch(key: string, delay: number): void {
    const run = () => {
      refreshTimer = undefined;
      void fetchSettings(key);
    };
    refreshTimer = delay > 0 ? task.delay(delay, run) : task.defer(run);
  }

  function ensureLoaded(): void {
    if (task.signal.aborted || loading || refreshTimer !== undefined) return;
    const key = currentReadyServerKey();
    if (key === undefined) return;
    if (loadState?.serverKey !== key) scheduleFetch(key, 0);
    else if (!loadState.errorKey && !pendingByServer.has(key)) {
      // An idle page render arms one read. Only an active scan renews its own timer.
      scheduleFetch(key, VISIBLE_REFRESH_SEC - (Date.now() - lastFetchedAt) / 1000);
    }
  }

  servers.changed.Connect(() => {
    const nextKey = servers.selectedKey();
    if (nextKey !== lastServerKey) {
      customEditing = false;
      syncDays("", true);
      lastServerKey = nextKey;
    } else if (servers.isReady(nextKey)) return;
    requestSeq += 1;
    loading = false;
    loadState = undefined;
    actionErrorKey = undefined;
    stopRefresh();
  });

  ctx.BindHotState(
    (): HotStateSnapshot => {
      const serverKey = servers.selectedKey();
      return {
        version: HOT_STATE_VERSION,
        ...(serverKey !== undefined ? { serverKey } : {}),
        customEditing,
        daysDirty: daysEditor.Text() !== lastSyncedDays,
      };
    },
    (raw: unknown) => {
      const saved = asPlainRecord(raw);
      if (
        saved === undefined ||
        saved.version !== HOT_STATE_VERSION ||
        typeof saved.customEditing !== "boolean" ||
        typeof saved.daysDirty !== "boolean" ||
        (saved.serverKey !== undefined && (typeof saved.serverKey !== "string" || saved.serverKey === ""))
      )
        return;

      if (saved.serverKey !== undefined && saved.serverKey !== servers.selectedKey()) {
        // Keep `lastServerKey` in sync so restoring the selected server does not wipe the host-preserved editor.
        lastServerKey = saved.serverKey;
        servers.select(saved.serverKey);
        lastServerKey = servers.selectedKey();
      }

      const activeKey = servers.selectedKey();
      if (activeKey !== undefined && saved.serverKey === activeKey && (saved.customEditing || saved.daysDirty)) {
        customEditing = saved.customEditing;
        lastSyncedDays = saved.daysDirty ? undefined : daysEditor.Text();
        rev.Fire();
      } else if (saved.serverKey !== activeKey) {
        syncDays("", true);
      }
    },
  );

  function beginAction(action: Action) {
    const targetKey = currentReadyServerKey();
    if (!loadState?.settings || loadState.serverKey !== targetKey || pendingByServer.has(targetKey)) return;
    const { revision } = loadState.settings;
    pendingByServer.set(targetKey, action);
    actionErrorKey = undefined;
    stopRefresh();
    requestSeq += 1;
    loading = false;
    rev.Fire();
    return { targetKey, revision };
  }

  async function save(patch: { enabled?: boolean; idleDays?: number }): Promise<void> {
    const target = beginAction(patch.idleDays === undefined ? "enabled" : "idleDays");
    if (!target) return;
    const { targetKey, revision } = target;
    let savedDays: number | undefined;
    try {
      const outcome = await callAutoArchiveRpc(
        Server,
        "updateSettings",
        { revision, ...patch },
        targetKey,
        SETTINGS_TIMEOUT_SEC,
      );
      if (outcome.status === "ok") {
        savedDays = patch.idleDays;
      } else if (isCurrent(targetKey)) {
        actionErrorKey = outcome.status === "conflict" ? "changed" : "saveFailed";
      }
    } catch (error) {
      if (isCurrent(targetKey)) actionErrorKey = rpcErrorKey(error) ?? "saveFailed";
    } finally {
      pendingByServer.delete(targetKey);
      if (isCurrent(targetKey)) await fetchSettings(targetKey);
      // Keep the draft until the refreshed value arrives, so the field does not flash the previous value.
      if (savedDays !== undefined && !task.signal.aborted && servers.selectedKey() === targetKey) {
        customEditing = false;
        syncDays(String(currentView()?.idleDays ?? savedDays), true);
      }
      if (isCurrent(targetKey)) rev.Fire();
    }
  }

  function parseValidDays(text: string, view: SettingsView): number | undefined {
    const trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const days = Number(trimmed);
    if (!Number.isInteger(days) || days < view.minIdleDays || days > view.maxIdleDays) return undefined;
    return days;
  }

  function selectIdleDays(value: string): void {
    const latest = currentView();
    if (latest === undefined) return;
    if (value === "custom") {
      customEditing = true;
      rev.Fire();
      return;
    }
    customEditing = false;
    syncDays(String(latest.idleDays), true);
    void save({ idleDays: Number(value) });
  }

  function saveCustomDays(): void {
    const current = currentView();
    if (current === undefined) return;
    const days = parseValidDays(daysEditor.Text(), current);
    if (days === undefined) {
      if (!task.signal.aborted) {
        Toast.Error(I18n.T("invalidDays", { min: current.minIdleDays, max: current.maxIdleDays }));
      }
      return;
    }
    void save({ idleDays: days });
  }

  async function archiveNow(): Promise<void> {
    const target = beginAction("runNow");
    if (!target) return;
    const { targetKey } = target;
    try {
      const preview = await callAutoArchiveRpc(Server, "preview", {}, targetKey, PREVIEW_TIMEOUT_SEC);
      if (!isCurrent(targetKey)) return;
      if (preview.count === 0) {
        Toast.Info(I18n.T("doneNone"));
        return;
      }
      const confirmed = await Dialog.ConfirmAsync({
        title: I18n.T("previewTitle", { count: preview.count }),
        body: I18n.T("previewDescription"),
        confirmLabel: I18n.T("previewConfirm"),
      });
      if (!confirmed || !isCurrent(targetKey)) return;
      const outcome = await callAutoArchiveRpc(Server, "runNow", {}, targetKey, RUN_TIMEOUT_SEC);
      if (!isCurrent(targetKey)) return;
      const done = I18n.T("done", { count: outcome.archived });
      if (outcome.failed > 0) {
        Toast.Error(done, I18n.T("failedCount", { count: outcome.failed }));
      } else if (outcome.archived > 0) {
        Toast.Success(done);
      } else {
        Toast.Info(done);
      }
    } catch (error) {
      if (isCurrent(targetKey)) {
        const detail = rpcErrorKey(error);
        Toast.Error(I18n.T("failed"), detail && I18n.T(detail));
      }
    } finally {
      pendingByServer.delete(targetKey);
      if (isCurrent(targetKey)) {
        await fetchSettings(targetKey);
        if (isCurrent(targetKey)) rev.Fire();
      }
    }
  }

  function formatTime(ms: number): string {
    return I18n.Date(ms, "monthDayYearTime");
  }

  function statusMessage(): string | undefined {
    const server = servers.selected();
    if (server === undefined) return I18n.T("offline");
    const health = servers.health(server.key);
    if (server.state === "incompatible" || health?.incompatible === true) return I18n.T("incompatible");
    if (!servers.isReady(server.key)) return I18n.T("offline");
    return loadState?.serverKey === server.key && loadState.errorKey ? I18n.T(loadState.errorKey) : undefined;
  }

  function statusText(view: SettingsView | undefined): string {
    if (view === undefined) return I18n.T("loading");
    if (view.status.scanning) return I18n.T("scanning");
    if (!view.enabled) return I18n.T("nextRunOff");
    return view.status.nextRunAt !== undefined
      ? I18n.T("nextRun", { time: formatTime(view.status.nextRunAt) })
      : I18n.T("nextRunOff");
  }

  function lastRunText(view: SettingsView | undefined): string | undefined {
    if (view === undefined) return undefined;
    const status = view.status;
    if (status.lastRunAt === undefined) return I18n.T("noRun");
    if (status.error !== undefined) return I18n.T("failed");
    const values = {
      time: formatTime(status.lastRunAt),
      scanned: status.scanned ?? 0,
      archived: status.archived ?? 0,
      failed: status.failed ?? 0,
    };
    return (status.failed ?? 0) > 0 ? I18n.T("lastRunFailed", values) : I18n.T("lastRun", values);
  }

  function showCustom(view: SettingsView | undefined): boolean {
    if (view === undefined) return false;
    return customEditing || daysEditor.Text() !== lastSyncedDays || !view.presets.includes(view.idleDays);
  }

  function selectValue(view: SettingsView | undefined): string | undefined {
    if (view === undefined) return undefined;
    return showCustom(view) ? "custom" : String(view.idleDays);
  }

  function selectOptions(view: SettingsView | undefined): UiSelectOption[] {
    const presets = view?.presets ?? [];
    return [
      ...presets.map((days) => ({ value: String(days), label: I18n.T("days", { count: days }) })),
      { value: "custom", label: I18n.T("custom") },
    ];
  }

  function renderPage(view: View): UiNode {
    const current = currentView();
    const serverKey = currentReadyServerKey();
    const pending = serverKey === undefined ? undefined : pendingByServer.get(serverKey);
    const disabled = current === undefined || pending !== undefined;

    const ruleRows: UiNode[] = [
      ui.settingsRow(
        {
          id: "auto-archive-enabled",
          title: I18n.T("enabled"),
          description: I18n.T("enabled.description"),
        },
        ui.switch({
          key: "auto-archive-enabled-switch",
          label: I18n.T("enabled"),
          checked: current?.enabled ?? false,
          disabled,
          onChange: view.Handler((ev) => {
            void save({ enabled: ev.checked === true });
          }),
        }),
      ),
      ui.settingsRow(
        {
          id: "auto-archive-idle-days",
          title: I18n.T("idleDays"),
          description: I18n.T("idleDays.description"),
        },
        ui.select({
          key: "auto-archive-idle-days-select",
          label: I18n.T("idleDays"),
          options: selectOptions(current),
          value: selectValue(current),
          placeholder: "…",
          disabled,
          onChange: view.Handler((ev) => {
            if (typeof ev.value !== "string") return;
            selectIdleDays(ev.value);
          }),
        }),
      ),
    ];

    if (current !== undefined && showCustom(current)) {
      const rawDays = daysEditor.Text().trim();
      const daysInvalid = rawDays !== "" && parseValidDays(rawDays, current) === undefined;
      ruleRows.push(
        ui.settingsRow(
          {
            id: "auto-archive-custom-days",
            title: I18n.T("customDays"),
            description: I18n.T("customDays.description", {
              min: current.minIdleDays,
              max: current.maxIdleDays,
            }),
          },
          ui.row({ key: "auto-archive-custom-controls", gap: 8, align: "center" }, [
            ui.field({
              key: "auto-archive-days-field",
              editor: daysEditor,
              label: I18n.T("customDays"),
              w: 96,
              size: "small",
              invalid: daysInvalid,
              disabled: pending !== undefined,
              onSubmit: view.Handler(() => {
                saveCustomDays();
              }),
            }),
            ui.button({
              key: "auto-archive-days-save",
              text: I18n.T("save"),
              variant: "neutral",
              size: "small",
              disabled: pending !== undefined,
              loading: pending === "idleDays",
              onPress: view.Handler(() => {
                saveCustomDays();
              }),
            }),
          ]),
        ),
      );
    }

    const statusError = statusMessage();
    const lastRun = lastRunText(current);
    const lastRunFailed = current?.status.error !== undefined || (current?.status.failed ?? 0) > 0;
    const refresh = ui.button({
      key: "auto-archive-refresh",
      text: I18n.T("refresh"),
      variant: "neutral",
      size: "small",
      disabled: serverKey === undefined || pending !== undefined,
      onPress: view.Handler(() => {
        if (actionErrorKey !== undefined) {
          actionErrorKey = undefined;
          rev.Fire();
        }
        if (serverKey !== undefined && !loading) void fetchSettings(serverKey);
      }),
    });

    const statusSectionItems: UiNode[] = [
      ui.settingsList({ key: "auto-archive-status-list", title: I18n.T("status") }, [
        statusError
          ? ui.row({ key: "auto-archive-status", w: "full", py: 20, gap: 16, minW: 0, align: "center" }, [
              ui.text(statusError, ERROR_TEXT, { grow: 1, shrink: true }),
              refresh,
            ])
          : ui.settingsRow(
              {
                id: "auto-archive-status",
                title: statusText(current),
                description: lastRunFailed ? undefined : lastRun,
              },
              refresh,
            ),
        ui.settingsRow(
          {
            id: "auto-archive-run-now",
            title: I18n.T("runNow"),
            description: I18n.T("runNow.description"),
          },
          ui.button({
            key: "auto-archive-run-now-btn",
            text: I18n.T("runNow"),
            icon: "archive",
            variant: "neutral",
            size: "small",
            disabled,
            loading: pending === "runNow",
            onPress: view.Handler(() => {
              void archiveNow();
            }),
          }),
        ),
      ]),
    ];

    if (lastRunFailed && lastRun !== undefined) {
      statusSectionItems.push(ui.text(lastRun, ERROR_TEXT, { key: "auto-archive-scan-error" }));
    }
    if (actionErrorKey !== undefined) {
      statusSectionItems.push(ui.text(I18n.T(actionErrorKey), ERROR_TEXT, { key: "auto-archive-action-error" }));
    }

    return ui.col({ key: "auto-archive-page", w: "full", gap: 32 }, [
      ui.settingsList({ key: "auto-archive-rules", title: I18n.T("rules") }, ruleRows),
      ui.col({ key: "auto-archive-status-section", w: "full", gap: 16 }, statusSectionItems),
    ]);
  }

  function pageAppearance(view: View): string {
    return `${servers.version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`;
  }

  function registerPage(): void {
    pageContribution?.Withdraw();
    pageContribution = ctx.AddSettingsPage({
      id: "auto-archive",
      icon: "archive",
      title: I18n.T("title"),
      description: I18n.T("description"),
      entries: [
        {
          id: "auto-archive-enabled",
          title: I18n.T("enabled"),
          description: I18n.T("enabled.description"),
          keywords: "auto archive idle sessions automatic",
        },
        {
          id: "auto-archive-idle-days",
          title: I18n.T("idleDays"),
          description: I18n.T("idleDays.description"),
          keywords: "auto archive idle days timeout period",
        },
        {
          id: "auto-archive-run-now",
          title: I18n.T("runNow"),
          description: I18n.T("runNow.description"),
          keywords: "auto archive scan run now",
        },
      ],
      renderActions: (view) =>
        view.Memo("actions", pageAppearance(view), () =>
          renderServerSwitcher(ctx, view, {
            selection: servers,
            key: "auto-archive-server-switcher",
          }),
        ),
      render: (view) => {
        ensureLoaded();
        return view.Memo("page", `${pageAppearance(view)}|${rev.Version()}|${daysEditor.Version()}`, () =>
          renderPage(view),
        );
      },
    });
  }

  registerPage();

  const i18nConn = I18n.Changed.Connect(() => {
    if (task.signal.aborted) return;
    registerPage();
    rev.Fire();
  });

  ctx.Disposing.Connect(() => {
    stopRefresh();
    i18nConn.Disconnect();
    pageContribution = undefined;
  });
});
