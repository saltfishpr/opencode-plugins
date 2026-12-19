import { renderServerSwitcher, type ServerSelection } from "@saltfishpr/opencode-shared-gui";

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

  const changed = ctx.CreateSignal<[]>();

  function notify(): void {
    if (!task.signal.aborted) changed.Fire();
  }

  let loadedServerKey: string | undefined;
  let settings: SettingsView | undefined;
  let loadError: LoadError | undefined;
  let loading = false;
  let loadGen = 0;
  let deferredLoad: TaskHandle | undefined;

  const pendingServers = new Set<string>();
  let actionError: string | undefined;

  const probes = createAgentProbes(Server, I18n, isCurrentReadyServer, notify);

  function isCurrentReadyServer(serverKey: string): boolean {
    return (
      !task.signal.aborted &&
      loadedServerKey === serverKey &&
      selection.selectedKey() === serverKey &&
      selection.isReady(serverKey)
    );
  }

  function isPending(serverKey: string): boolean {
    return pendingServers.has(serverKey) || (loadedServerKey === serverKey && loading);
  }

  function applySettings(serverKey: string, next: SettingsView): void {
    if (!isCurrentReadyServer(serverKey)) return;
    deferredLoad?.cancel();
    deferredLoad = undefined;
    loadGen += 1;
    loading = false;
    loadError = undefined;
    settings = next;
    probes.sync(serverKey, next);
    notify();
  }

  async function loadSettings(serverKey: string, force = false): Promise<void> {
    if ((!force && loading) || !isCurrentReadyServer(serverKey)) return;

    deferredLoad?.cancel();
    deferredLoad = undefined;
    const gen = ++loadGen;
    loading = true;
    loadError = undefined;
    notify();

    const isCancelled = () => loadGen !== gen || !isCurrentReadyServer(serverKey);
    const result = await callAcpRpc(Server, "getSettings", {}, { server: serverKey, isCancelled });
    if (isCancelled()) return;

    if (!result.ok) {
      loading = false;
      settings = undefined;
      loadError =
        result.type === "rpc.unavailable"
          ? "unavailable"
          : result.type === "rpc.method_not_found" || result.status === 404
            ? "updatePlugin"
            : "loadFailed";
      notify();
      return;
    }

    applySettings(serverKey, result.output);
  }

  function syncSelectedServer(key: string | undefined): void {
    const readyKey = key !== undefined && selection.isReady(key) ? key : undefined;
    if (readyKey === loadedServerKey) return;
    deferredLoad?.cancel();
    deferredLoad = undefined;
    loadGen += 1;
    loadedServerKey = readyKey;
    settings = undefined;
    loadError = undefined;
    loading = false;
    actionError = undefined;
    probes.reset();
  }

  async function runMutation(
    serverKey: string,
    call: () => Promise<RpcCallResult<MutationResult>>,
    onSuccess?: () => void,
  ): Promise<MutationResult> {
    if (task.signal.aborted || pendingServers.has(serverKey) || !selection.isReady(serverKey)) {
      return { status: "saveFailed" };
    }
    pendingServers.add(serverKey);
    notify();
    try {
      const res = await call();
      const outcome: MutationResult = res.ok ? res.output : { status: "saveFailed" };
      if (outcome.status === "ok") onSuccess?.();
      if ((outcome.status === "ok" || outcome.status === "conflict") && isCurrentReadyServer(serverKey)) {
        if (outcome.settings !== undefined) applySettings(serverKey, outcome.settings);
        else void loadSettings(serverKey, true);
      }
      return outcome;
    } finally {
      pendingServers.delete(serverKey);
      notify();
    }
  }

  async function runAction(serverKey: string, call: () => Promise<RpcCallResult<MutationResult>>): Promise<void> {
    if (isPending(serverKey) || !isCurrentReadyServer(serverKey)) return;
    actionError = undefined;
    const outcome = await runMutation(serverKey, call);
    if (outcome.status !== "ok" && isCurrentReadyServer(serverKey)) {
      actionError = I18n.T(outcome.status === "conflict" ? "changed" : `error.${outcome.status}`);
      notify();
    }
  }

  const agentDialog = registerAgentDialog(ctx, (target, input) =>
    runMutation(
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
    ),
  );

  function openAgentForm(serverKey: string, revision: number, initial?: AgentInput | AgentView): void {
    if (!isCurrentReadyServer(serverKey) || isPending(serverKey)) return;
    agentDialog.open(serverKey, revision, initial);
  }

  function serverDisplayName(server: ServerInfo): string {
    const name = server.name || server.key;
    const hint = server.key === "local" && server.isLocal ? I18n.T("thisComputer") : "";
    return hint && hint !== name ? `${name} · ${hint}` : name;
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
      void runAction(server.key, () =>
        callAcpRpc(Server, "setEnabled", { revision, id: agent.id, enabled: !agent.enabled }, { server: server.key }),
      );
    } else if (picked === "remove") {
      const confirmed = await Dialog.ConfirmAsync({
        title: I18n.T("removeTitle", { name: agent.name, server: serverDisplayName(server) }),
        body: I18n.T("removeDescription"),
        confirmLabel: I18n.T("remove"),
        cancelLabel: I18n.T("cancel"),
        destructive: true,
      });
      if (confirmed) {
        void runAction(server.key, () =>
          callAcpRpc(Server, "removeAgent", { revision, id: agent.id }, { server: server.key }),
        );
      }
    }
  }

  function registerPage(): void {
    ctx.AddSettingsPage({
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
        view.Memo(
          "acp-settings-actions",
          `${selection.version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`,
          () => renderServerSwitcher(ctx, view, { selection, key: "acp-server-switcher" }),
        ),
      render: (view) => {
        const selected = selection.selected();
        const selectedKey = selected?.key;
        syncSelectedServer(selectedKey);
        if (
          loadedServerKey !== undefined &&
          settings === undefined &&
          !loading &&
          loadError === undefined &&
          deferredLoad === undefined
        ) {
          const serverKey = loadedServerKey;
          deferredLoad = task.defer(() => {
            deferredLoad = undefined;
            void loadSettings(serverKey);
          });
        }

        const memoVersion = `${changed.Version()}|${selection.version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`;
        return view.Memo("acp-settings-page", memoVersion, () => {
          const current = settings;
          const pending = selectedKey !== undefined && isPending(selectedKey);
          const serverHealth = selected !== undefined ? selection.health(selected.key) : null;

          let statusMessage: string | undefined;
          if (selected === undefined) {
            statusMessage = selection.keys().length === 0 ? undefined : I18n.T("offline");
          } else if (selected.state === "incompatible" || serverHealth?.incompatible === true) {
            statusMessage = I18n.T("incompatible");
          } else if (!selection.isReady(selected.key)) {
            statusMessage = I18n.T("offline");
          } else if (loadError !== undefined) {
            statusMessage = I18n.T(loadError);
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
            const canRetry =
              selected !== undefined && selection.isReady(selected.key) && loadError !== undefined && !loading;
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
                        void loadSettings(selected.key);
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

          return ui.col({ key: "acp-settings-content", w: "full", gap: 32 }, [
            ui.col({ key: "acp-agents-section", w: "full", gap: 16 }, [
              ui.col({ key: "acp-agents-card-group", w: "full", gap: 8 }, [
                ui.row({ w: "full", align: "center", justify: "between", gap: 12 }, [
                  ui.text(I18n.T("agents"), SECTION_TITLE),
                  ui.row({ gap: 8, align: "center" }, headingActions),
                ]),
                ui.settingsList({ key: "acp-agents-list", catalog: true, w: "full" }, listRows),
              ]),
              actionError !== undefined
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
                    void runAction(selected.key, () =>
                      callAcpRpc(
                        Server,
                        "setLogLevel",
                        { revision: current.revision, logLevel: nextLevel },
                        { server: selected.key },
                      ),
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

  selection.changed.Connect(() => {
    if (task.signal.aborted) return;
    syncSelectedServer(selection.selectedKey());
  });

  registerPage();

  I18n.Changed.Connect(() => {
    if (task.signal.aborted) return;
    registerPage();
  });

  ctx.Disposing.Connect(() => {
    deferredLoad?.cancel();
    deferredLoad = undefined;
    loadGen += 1;
    probes.reset();
  });
}
