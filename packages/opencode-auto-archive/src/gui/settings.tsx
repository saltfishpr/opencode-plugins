import { usePlugin, type ServerRef } from "@opencode/plugin/gui";
import { Show, createEffect, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import { AutoArchiveRpc, type MutationResult, type SettingsView } from "../rpc.js";
import { definition } from "./definition.js";
import { retryUnavailable } from "./shared.js";

const REFRESH_INTERVAL_MS = 10_000;

type Connection = { id: string; client: ServerRef["client"] };
type LoadError = "unavailable" | "updatePlugin" | "loadFailed";
type LoadResult = { connection: Connection; settings: SettingsView } | { connection: Connection; error: LoadError };

export function Settings() {
  const ctx = usePlugin<typeof definition>();
  const serverIDs = () => ctx.servers.list();

  const [chosen, setChosen] = createSignal<string>();
  const selectedID = () => {
    const ids = serverIDs();
    const wanted = chosen();
    if (wanted !== undefined && ids.includes(wanted)) return wanted;
    return ids.find((id) => ctx.servers.get(id)?.local) ?? ids[0];
  };
  const selected = () => ctx.servers.get(selectedID() ?? "");

  // Keep the same object while the server and client are unchanged, so the resource below does not refetch on render.
  const connection = createMemo<Connection | undefined>((previous) => {
    const server = selected();
    if (!server?.connected || !server.compatible) return undefined;
    const client = server.client;
    return previous?.id === server.id && previous.client === client ? previous : { id: server.id, client };
  });

  const [resource, { refetch }] = createResource(
    () => connection() ?? false,
    async (target): Promise<LoadResult> => {
      try {
        const settings = await retryUnavailable(() =>
          target.client.rpc(AutoArchiveRpc).getSettings({}, { signal: AbortSignal.timeout(10_000) }),
        );
        return { connection: target, settings };
      } catch (error) {
        const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
        let loadError: LoadError = "loadFailed";
        if (type === "rpc.unavailable") loadError = "unavailable";
        else if (type === "rpc.method_not_found") loadError = "updatePlugin";
        return { connection: target, error: loadError };
      }
    },
  );

  // Drop a result whose connection is no longer selected, so switching servers never shows the previous one's settings.
  const result = () => (resource.latest?.connection === connection() ? resource.latest : undefined);
  const view = () => {
    const current = result();
    return current !== undefined && "settings" in current ? current.settings : undefined;
  };

  createEffect(() => {
    if (connection() === undefined) return;
    const timer = setInterval(() => {
      if (!resource.loading) void refetch();
    }, REFRESH_INTERVAL_MS);
    onCleanup(() => clearInterval(timer));
  });

  const [pending, setPending] = createSignal<string>();
  const [actionError, setActionError] = createSignal<string>();
  const [customEditing, setCustomEditing] = createSignal(false);
  const [daysDraft, setDaysDraft] = createSignal("");
  const [daysDirty, setDaysDirty] = createSignal(false);

  // Switching servers drops the local draft so it never leaks between servers.
  createEffect(() => {
    connection();
    setCustomEditing(false);
    setDaysDirty(false);
    setActionError(undefined);
  });

  createEffect(() => {
    const current = view();
    if (current === undefined || daysDirty()) return;
    setDaysDraft(String(current.idleDays));
  });

  const formatTime = (value: number) =>
    new Intl.DateTimeFormat(ctx.locale.locale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

  const serverLabel = (server: ServerRef) => (server.local ? `${server.name} · ${ctx.t("thisComputer")}` : server.name);

  function statusMessage(): string | undefined {
    const server = selected();
    if (server === undefined) return ctx.t("offline");
    if (!server.compatible) return ctx.t("incompatible");
    if (!server.connected) return ctx.t("offline");
    const current = result();
    return current !== undefined && "error" in current ? ctx.t(current.error) : undefined;
  }

  const showCustom = () => {
    if (customEditing()) return true;
    const current = view();
    return current !== undefined && !current.presets.includes(current.idleDays);
  };

  const selectValue = () => {
    const current = view();
    if (current === undefined || showCustom()) return "custom";
    return String(current.idleDays);
  };

  const selectOptions = () => {
    const presets = view()?.presets ?? [];
    return [
      ...presets.map((days) => ({ value: String(days), label: ctx.t("days", { count: String(days) }) })),
      { value: "custom", label: ctx.t("custom") },
    ];
  };

  async function save(patch: { enabled?: boolean; idleDays?: number }, action: string) {
    const current = view();
    const target = connection();
    if (current === undefined || target === undefined || pending() !== undefined) return;
    setPending(action);
    setActionError(undefined);
    let saved = false;
    try {
      const outcome: MutationResult = await target.client
        .rpc(AutoArchiveRpc)
        .updateSettings({ revision: current.revision, ...patch }, { signal: AbortSignal.timeout(10_000) });
      if (outcome.status !== "ok") {
        setActionError(outcome.status === "conflict" ? ctx.t("changed") : ctx.t("saveFailed"));
        return;
      }
      saved = true;
    } catch {
      setActionError(ctx.t("saveFailed"));
    } finally {
      setPending(undefined);
      if (connection() === target) await refetch();
      // Keep the draft until the refreshed value arrives, so the input does not flash the previous value.
      if (saved && patch.idleDays !== undefined) {
        setDaysDirty(false);
        setCustomEditing(false);
      }
    }
  }

  function saveCustomDays() {
    const current = view();
    if (current === undefined) return;
    const text = daysDraft().trim();
    const days = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isInteger(days) || days < current.minIdleDays || days > current.maxIdleDays) {
      ctx.toast.show({
        title: ctx.t("invalidDays", { min: String(current.minIdleDays), max: String(current.maxIdleDays) }),
        variant: "error",
      });
      return;
    }
    void save({ idleDays: days }, "idleDays");
  }

  async function archiveNow() {
    const current = view();
    const target = connection();
    if (current === undefined || target === undefined || pending() !== undefined) return;
    setPending("runNow");
    setActionError(undefined);
    try {
      const rpc = target.client.rpc(AutoArchiveRpc);
      const preview = await rpc.preview({}, { signal: AbortSignal.timeout(60_000) });
      if (preview.count === 0) {
        ctx.toast.show({ title: ctx.t("doneNone") });
        return;
      }
      const confirmed = await ctx.dialogs.confirm({
        title: ctx.t("previewTitle", { count: String(preview.count) }),
        description: ctx.t("previewDescription"),
        confirm: ctx.t("previewConfirm"),
      });
      if (!confirmed) return;
      const outcome = await rpc.runNow({}, { signal: AbortSignal.timeout(120_000) });
      ctx.toast.show({
        title: ctx.t("done", { count: String(outcome.archived) }),
        description: outcome.failed > 0 ? ctx.t("failedCount", { failed: String(outcome.failed) }) : undefined,
        variant: outcome.failed > 0 ? "error" : outcome.archived > 0 ? "success" : "default",
      });
    } catch {
      ctx.toast.show({ title: ctx.t("failed"), variant: "error" });
    } finally {
      setPending(undefined);
      if (connection() === target) await refetch();
    }
  }

  function statusText(): string {
    const current = view();
    if (current === undefined) return ctx.t("loading");
    if (current.status.scanning) return ctx.t("scanning");
    if (!current.enabled) return ctx.t("nextRunOff");
    return current.status.nextRunAt !== undefined
      ? ctx.t("nextRun", { time: formatTime(current.status.nextRunAt) })
      : ctx.t("nextRunOff");
  }

  function lastRunText(): string | undefined {
    const current = view();
    if (current === undefined) return undefined;
    const status = current.status;
    if (status.lastRunAt === undefined) return ctx.t("noRun");
    if (status.error !== undefined) return ctx.t("failed");
    const values = {
      time: formatTime(status.lastRunAt),
      scanned: String(status.scanned ?? 0),
      archived: String(status.archived ?? 0),
      failed: String(status.failed ?? 0),
    };
    return (status.failed ?? 0) > 0 ? ctx.t("lastRunFailed", values) : ctx.t("lastRun", values);
  }

  return (
    <ctx.ui.SettingsLayout
      title={ctx.t("title")}
      description={ctx.t("description")}
      actions={
        <Show when={serverIDs().length > 1}>
          <ctx.ui.Select
            label={ctx.t("server")}
            options={serverIDs().map((id) => {
              const server = ctx.servers.get(id);
              return { value: id, label: server ? serverLabel(server) : id };
            })}
            value={selectedID()}
            onChange={(id) => {
              setChosen(id);
              setActionError(undefined);
            }}
          />
        </Show>
      }
    >
      <Show
        when={view()}
        fallback={
          <ctx.ui.SettingsSection>
            <ctx.ui.SettingsRow title={statusMessage() ?? ctx.t("loading")} />
          </ctx.ui.SettingsSection>
        }
      >
        {(current: () => SettingsView) => (
          <>
            <ctx.ui.SettingsSection title={ctx.t("rules")}>
              <ctx.ui.SettingsRow
                id="auto-archive-enabled"
                title={ctx.t("enabled")}
                description={ctx.t("enabled.description")}
              >
                <ctx.ui.Switch
                  label={ctx.t("enabled")}
                  hideLabel
                  checked={current().enabled}
                  disabled={pending() !== undefined}
                  onChange={(checked) => void save({ enabled: checked }, "enabled")}
                />
              </ctx.ui.SettingsRow>
              <ctx.ui.SettingsRow
                id="auto-archive-idle-days"
                title={ctx.t("idleDays")}
                description={ctx.t("idleDays.description")}
              >
                <ctx.ui.Select
                  label={ctx.t("idleDays")}
                  options={selectOptions()}
                  value={selectValue()}
                  disabled={pending() !== undefined}
                  onChange={(value) => {
                    if (value === "custom") {
                      setCustomEditing(true);
                      if (!daysDirty()) setDaysDraft(String(current().idleDays));
                      return;
                    }
                    setCustomEditing(false);
                    setDaysDirty(false);
                    void save({ idleDays: Number(value) }, "idleDays");
                  }}
                />
              </ctx.ui.SettingsRow>
              <Show when={showCustom()}>
                <ctx.ui.SettingsRow
                  title={ctx.t("customDays")}
                  description={ctx.t("customDays.description", {
                    min: String(current().minIdleDays),
                    max: String(current().maxIdleDays),
                  })}
                >
                  <div class="auto-archive-controls">
                    <ctx.ui.TextInput
                      class="auto-archive-days"
                      label={ctx.t("customDays")}
                      value={daysDraft()}
                      disabled={pending() !== undefined}
                      onInput={(value) => {
                        setDaysDirty(true);
                        setDaysDraft(value);
                      }}
                      onSubmit={() => saveCustomDays()}
                    />
                    <ctx.ui.Button
                      size="small"
                      disabled={pending() !== undefined}
                      busy={pending() === "idleDays"}
                      onClick={() => saveCustomDays()}
                    >
                      {ctx.t("save")}
                    </ctx.ui.Button>
                  </div>
                </ctx.ui.SettingsRow>
              </Show>
            </ctx.ui.SettingsSection>

            <ctx.ui.SettingsSection
              title={ctx.t("status")}
              footer={
                <Show when={actionError()}>{(text: () => string) => <p class="auto-archive-error">{text()}</p>}</Show>
              }
            >
              <ctx.ui.SettingsRow title={statusText()} description={lastRunText()} />
              <ctx.ui.SettingsRow
                id="auto-archive-run-now"
                title={ctx.t("runNow")}
                description={ctx.t("runNow.description")}
              >
                <ctx.ui.Button
                  variant="neutral"
                  size="small"
                  icon="archive"
                  disabled={pending() !== undefined}
                  busy={pending() === "runNow"}
                  onClick={() => void archiveNow()}
                >
                  {ctx.t("runNow")}
                </ctx.ui.Button>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>
          </>
        )}
      </Show>
    </ctx.ui.SettingsLayout>
  );
}
