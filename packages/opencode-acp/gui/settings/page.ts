import {
  createServerSettingsStore,
  formatServerName,
  renderServerSwitcher,
  type ServerSelection,
  type ServerSettingsMutationResult,
} from "@saltfishpr/opencode-shared-gui";

import type { AgentInput, AgentView, MutationResult, SettingsView } from "../../src/rpc";
import { callAcpRpc, type RpcCallResult } from "../rpc-client";
import { registerAgentDialog } from "./agent-dialog";
import { createAgentProbes } from "./agent-probe";
import { renderAgentRow } from "./agent-row";

const ui = require("@opencode/ui");

type LogLevel = SettingsView["logLevel"];
type LoadError = "unavailable" | "updatePlugin" | "loadFailed";

const LOG_LEVELS = ["silent", "error", "warn", "info", "debug"] as const satisfies readonly LogLevel[];

const PRESETS: readonly AgentInput[] = [
  { id: "agy", name: "Antigravity", command: "agy", args: ["acp", "--process-per-session"], env: {} },
];

const SECTION_TITLE = Object.freeze({
  size: 13,
  weight: "medium" as const,
  lineHeight: 16,
  color: "text-chrome" as const,
  noWrap: true,
});

export function registerSettingsPage(ctx: WindowContext, selection: ServerSelection): void {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Menu = ctx.GetService("Menu");
  const Theme = ctx.GetService("Theme");

  let actionError: string | undefined;
  let pageContribution: Contribution | undefined;

  function isCurrentReadyServer(serverKey: string): boolean {
    return !task.signal.aborted && selection.selectedKey() === serverKey && selection.isReady(serverKey);
  }

  const probes = createAgentProbes(Server, I18n, isCurrentReadyServer, () => store.notify());

  const store = createServerSettingsStore<SettingsView, LoadError>(ctx, {
    selection,
    async load({ serverKey, isCancelled }) {
      const result = await callAcpRpc(Server, "getSettings", {}, { server: serverKey, isCancelled });
      if (!result.ok) {
        const error: LoadError =
          result.type === "rpc.unavailable"
            ? "unavailable"
            : result.type === "rpc.method_not_found" || result.status === 404
              ? "updatePlugin"
              : "loadFailed";
        return { ok: false, error };
      }
      return { ok: true, settings: result.output };
    },
    onSettings(serverKey, settings) {
      if (isCurrentReadyServer(serverKey)) {
        probes.sync(serverKey, settings);
      }
    },
  });

  function isBusy(serverKey: string): boolean {
    const snap = store.snapshot(serverKey);
    return snap.status === "ready" && (snap.mutating || snap.reloading);
  }

  async function runMutation(
    serverKey: string,
    call: () => Promise<RpcCallResult<MutationResult>>,
    onSuccess?: () => void,
    tag?: string,
  ): Promise<ServerSettingsMutationResult<MutationResult>> {
    return store.mutate(
      serverKey,
      async (m) => {
        const res = await call();
        const outcome: MutationResult = res.ok ? res.output : { status: "saveFailed" };
        if (outcome.status === "ok") onSuccess?.();
        if (outcome.status === "ok" || outcome.status === "conflict") {
          if (outcome.settings !== undefined) m.apply(outcome.settings);
          else await m.reload();
        }
        return outcome;
      },
      tag !== undefined ? { tag } : undefined,
    );
  }

  async function runAction(
    serverKey: string,
    call: () => Promise<RpcCallResult<MutationResult>>,
    tag?: string,
  ): Promise<void> {
    if (!isCurrentReadyServer(serverKey) || isBusy(serverKey)) return;
    actionError = undefined;
    const result = await runMutation(serverKey, call, undefined, tag);
    if (!result.ok) return;
    if (result.value.status !== "ok" && isCurrentReadyServer(serverKey)) {
      actionError = I18n.T(result.value.status === "conflict" ? "changed" : `error.${result.value.status}`);
      store.notify();
    }
  }

  const agentDialog = registerAgentDialog(ctx, async (target, input) => {
    const result = await runMutation(
      target.serverKey,
      () =>
        callAcpRpc(
          Server,
          "saveAgent",
          { revision: target.revision, create: target.mode !== "edit", agent: input },
          { server: target.serverKey },
        ),
      () => {
        if (isCurrentReadyServer(target.serverKey)) probes.invalidate(input.id);
      },
      "saveAgent",
    );
    return result.ok ? result.value : { status: "saveFailed" };
  });

  function openAgentForm(serverKey: string, revision: number, initial?: AgentInput | AgentView): void {
    if (!isCurrentReadyServer(serverKey) || isBusy(serverKey)) return;
    agentDialog.open(serverKey, revision, initial);
  }

  async function openAgentMenu(
    menuAnchor: string,
    server: ServerInfo,
    revision: number,
    agent: AgentView,
  ): Promise<void> {
    const items: MenuEntry[] = [
      { id: "edit", title: I18n.T("edit") },
      {
        id: "refresh",
        title: I18n.T("probe.refresh"),
        enabled: agent.enabled && probes.get(agent.id)?.status !== "probing",
      },
      { id: "toggle", title: I18n.T(agent.enabled ? "disable" : "enable") },
      { kind: "separator" },
      { id: "remove", title: I18n.T("remove"), danger: true },
    ];

    const picked = await Menu.OpenAsync({
      anchorKey: menuAnchor,
      items,
      label: I18n.T("more", { name: agent.name }),
      align: "end",
    });
    if (!isCurrentReadyServer(server.key)) return;
    if (picked === "edit") {
      openAgentForm(server.key, revision, agent);
    } else if (picked === "refresh") {
      probes.probeOne(server.key, agent, true);
    } else if (picked === "toggle") {
      void runAction(
        server.key,
        () =>
          callAcpRpc(Server, "setEnabled", { revision, id: agent.id, enabled: !agent.enabled }, { server: server.key }),
        "setEnabled",
      );
    } else if (picked === "remove") {
      const confirmed = await Dialog.ConfirmAsync({
        title: I18n.T("removeTitle", {
          name: agent.name,
          server: formatServerName(server, I18n.T("thisComputer")),
        }),
        body: I18n.T("removeDescription"),
        confirmLabel: I18n.T("remove"),
        cancelLabel: I18n.T("cancel"),
        destructive: true,
      });
      if (confirmed) {
        void runAction(
          server.key,
          () => callAcpRpc(Server, "removeAgent", { revision, id: agent.id }, { server: server.key }),
          "removeAgent",
        );
      }
    }
  }

  let activeReadyKey = (() => {
    const key = selection.selectedKey();
    return key !== undefined && selection.isReady(key) ? key : undefined;
  })();

  const selectionConn = selection.changed.Connect(() => {
    if (task.signal.aborted) return;
    const key = selection.selectedKey();
    const nextReadyKey = key !== undefined && selection.isReady(key) ? key : undefined;
    if (nextReadyKey === activeReadyKey) return;
    activeReadyKey = nextReadyKey;
    actionError = undefined;
    probes.reset();
    if (nextReadyKey !== undefined) {
      const snap = store.snapshot(nextReadyKey);
      if (snap.status === "ready") {
        probes.sync(nextReadyKey, snap.settings);
      }
    }
    store.notify();
  });

  function registerPage(): void {
    pageContribution?.Withdraw();
    pageContribution = ctx.AddSettingsPage({
      id: "acp",
      icon: "task",
      title: I18n.T("title"),
      description: I18n.T("description"),
      entries: [
        {
          id: "acp-log",
          title: I18n.T("logLevel"),
          description: I18n.T("logLevelDescription"),
          keywords: "acp log level debug warn error silent",
        },
      ],
      renderActions: (view) =>
        renderServerSwitcher(ctx, view, { selection: store.selection, key: "acp-server-switcher" }),
      render: (view) => {
        store.ensureLoaded();
        const memoVersion = `${store.version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`;
        return view.Memo("acp-settings-page", memoVersion, () => {
          const snap = store.snapshot();
          const selected = snap.server;
          const selectedKey = snap.serverKey;
          const current = snap.status === "ready" ? snap.settings : undefined;
          const pending = snap.status === "ready" && (snap.mutating || snap.reloading);

          let statusMessage: string | undefined;
          if (snap.status === "unavailable") {
            if (snap.reason === "no-servers") {
              statusMessage = undefined;
            } else if (snap.reason === "incompatible") {
              statusMessage = I18n.T("incompatible");
            } else {
              statusMessage = I18n.T("offline");
            }
          } else if (snap.status === "error") {
            statusMessage = I18n.T(snap.error);
          }

          const agents = current?.agents ?? [];
          const canRecheck =
            selectedKey !== undefined &&
            agents.some((agent) => agent.enabled && probes.get(agent.id)?.status !== "probing");

          const addAnchor = "acp-add-agent-btn";
          const headingActions: UiNode[] = [
            ui.button({
              key: "acp-recheck-all",
              text: I18n.T("probe.recheckAll"),
              icon: "refresh",
              variant: "neutral",
              size: "small",
              disabled: !canRecheck || pending,
              onPress: view.Handler(() => {
                if (selected === undefined || current === undefined) return;
                probes.probeAll(selected.key, current.agents);
              }),
            }),
            ui.button({
              key: addAnchor,
              text: I18n.T("add"),
              icon: "plus",
              variant: "neutral",
              size: "small",
              disabled: current === undefined || pending,
              menuTrigger: true,
              onPress: view.Handler(async () => {
                if (selected === undefined || current === undefined) return;
                const items: MenuEntry[] = [
                  ...PRESETS.map((preset) => {
                    const added = current.agents.some((a) => a.id === preset.id);
                    return {
                      id: `preset:${preset.id}`,
                      title: added ? `${preset.name} · ${I18n.T("added")}` : preset.name,
                      enabled: !added,
                    };
                  }),
                  { kind: "separator" as const },
                  { id: "custom", title: I18n.T("custom") },
                ];
                const picked = await Menu.OpenAsync({
                  anchorKey: addAnchor,
                  items,
                  label: I18n.T("add"),
                  align: "end",
                });
                if (picked === "custom") {
                  openAgentForm(selected.key, current.revision);
                } else if (typeof picked === "string" && picked.startsWith("preset:")) {
                  const presetId = picked.slice("preset:".length);
                  const preset = PRESETS.find((p) => p.id === presetId);
                  if (preset !== undefined) {
                    openAgentForm(selected.key, current.revision, preset);
                  }
                }
              }),
            }),
          ];

          let listRows: UiNode[];
          if (current === undefined || selected === undefined) {
            const canRetry = snap.status === "error";
            listRows = [
              ui.row({ key: "acp-agents-status", w: "full", py: 18, gap: 8, align: "center", justify: "center" }, [
                statusMessage === undefined ? ui.loader({ size: 14 }) : null,
                ui.text(statusMessage ?? I18n.T("loading"), {
                  size: 13,
                  weight: "regular",
                  lineHeight: 20,
                  color: "text-muted",
                  wrap: true,
                }),
                canRetry
                  ? ui.button({
                      key: "acp-settings-retry",
                      text: I18n.T("tasks.retry"),
                      size: "small",
                      variant: "neutral",
                      onPress: view.Handler(() => {
                        void store.reload(snap.serverKey);
                      }),
                    })
                  : null,
              ]),
            ];
          } else if (agents.length === 0) {
            listRows = [
              ui.row({ key: "acp-agents-empty", w: "full", py: 18, align: "center", justify: "center" }, [
                ui.text(I18n.T("empty"), {
                  size: 13,
                  weight: "regular",
                  lineHeight: 20,
                  color: "text-muted",
                  wrap: true,
                }),
              ]),
            ];
          } else {
            listRows = agents.map((agent) =>
              renderAgentRow(view, I18n, {
                serverKey: selected.key,
                agent,
                pending,
                probe: probes.get(agent.id),
                onRecheck: () => {
                  probes.probeOne(selected.key, agent, true);
                },
                onMenu: (anchor) => openAgentMenu(anchor, selected, current.revision, agent),
              }),
            );
          }

          const reloadError = snap.status === "ready" ? snap.reloadError : undefined;

          return ui.col({ key: "acp-settings-content", w: "full", gap: 32 }, [
            ui.col({ key: "acp-agents-section", w: "full", gap: 16 }, [
              ui.col({ key: "acp-agents-card-group", w: "full", gap: 8 }, [
                ui.row({ w: "full", align: "center", justify: "between", gap: 12 }, [
                  ui.text(I18n.T("agents"), SECTION_TITLE),
                  ui.row({ gap: 8, align: "center" }, headingActions),
                ]),
                ui.settingsList({ key: "acp-agents-list", catalog: true, w: "full" }, listRows),
              ]),
              reloadError !== undefined
                ? ui.row({ key: "acp-refresh-error", w: "full", gap: 12, align: "center" }, [
                    ui.text(I18n.T(reloadError), {
                      grow: 1,
                      shrink: true,
                      minW: 0,
                      size: 12,
                      lineHeight: 16,
                      color: "status-danger",
                      wrap: true,
                      role: "alert",
                    }),
                    ui.button({
                      key: "acp-refresh-retry",
                      text: I18n.T("tasks.retry"),
                      size: "small",
                      variant: "neutral",
                      disabled: pending,
                      onPress: view.Handler(() => {
                        if (selectedKey !== undefined) void store.reload(selectedKey);
                      }),
                    }),
                  ])
                : actionError !== undefined
                  ? ui.text(actionError, {
                      key: "acp-action-error",
                      size: 12,
                      lineHeight: 16,
                      color: "status-danger",
                      wrap: true,
                      role: "alert",
                    })
                  : null,
            ]),
            ui.settingsList({ key: "acp-log-section", w: "full" }, [
              ui.settingsRow(
                {
                  id: "acp-log",
                  title: I18n.T("logLevel"),
                  description: I18n.T("logLevelDescription"),
                },
                ui.select({
                  key: "acp-log-level-select",
                  label: I18n.T("logLevel"),
                  value: current?.logLevel,
                  placeholder: "…",
                  disabled: current === undefined || pending,
                  options: LOG_LEVELS.map((level) => ({
                    value: level,
                    label: I18n.T(`logLevel.${level}`),
                  })),
                  onChange: view.Handler((ev) => {
                    if (selected === undefined || current === undefined) return;
                    const nextLevel = ev.value as LogLevel | undefined;
                    if (nextLevel === undefined || nextLevel === current.logLevel) return;
                    void runAction(
                      selected.key,
                      () =>
                        callAcpRpc(
                          Server,
                          "setLogLevel",
                          { revision: current.revision, logLevel: nextLevel },
                          { server: selected.key },
                        ),
                      "setLogLevel",
                    );
                  }),
                }),
              ),
            ]),
          ]);
        });
      },
    });
  }

  registerPage();

  const i18nConn = I18n.Changed.Connect(() => {
    if (task.signal.aborted) return;
    registerPage();
  });

  ctx.Disposing.Connect(() => {
    selectionConn.Disconnect();
    i18nConn.Disconnect();
    pageContribution = undefined;
    probes.reset();
  });
}
