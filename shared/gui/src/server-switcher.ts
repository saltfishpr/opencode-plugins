import type { ServerSelection } from "./server-selection";
import { formatServerName, serverIndicatorProps } from "./server-status";

const ui = require("@opencode/ui");

export interface ServerSwitcherOptions {
  /** Server selection controller created with `createServerSelection(ctx)`. */
  readonly selection: ServerSelection;
  /** Stable key prefix for controls (defaults to `"oc-server-switcher"`). */
  readonly key?: string;
}

interface SwitcherLabels {
  readonly server: string;
  readonly thisComputer: string;
  readonly manageServers: string;
  readonly incompatible: string;
  readonly authRequired: string;
  readonly connecting: string;
  readonly unreachable: string;
}

function statusSuffix(server: ServerInfo, health: ServerHealth | null, labels: SwitcherLabels): string | undefined {
  if (server.state === "incompatible" || health?.incompatible === true) return labels.incompatible;
  if (server.state === "auth") return labels.authRequired;
  if (server.state === "starting" || (server.state !== "ready" && health?.checking === true)) return labels.connecting;
  if (server.state === "failed" || server.state === "stopped" || health?.healthy === false) return labels.unreachable;
  return undefined;
}

function formatOptionLabel(server: ServerInfo, health: ServerHealth | null, labels: SwitcherLabels): string {
  const text = formatServerName(server, labels.thisComputer);
  const status = statusSuffix(server, health, labels);
  return status !== undefined ? `${text} (${status})` : text;
}

/**
 * Renders a memoized native Psychoscript server switcher (`ui.serverIndicator` + `ui.select`)
 * suitable for `AddSettingsPage({ renderActions })` or a settings page header.
 */
export function renderServerSwitcher(ctx: WindowContext, view: View, options: ServerSwitcherOptions): UiNode | null {
  const { selection, key } = options;
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const prefix = key ?? "oc-server-switcher";
  const memoVersion = `${selection.version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`;

  return view.Memo(`${prefix}-memo`, memoVersion, () => {
    const servers = selection.list();
    if (servers.length <= 1) {
      return null;
    }

    const labels: SwitcherLabels = {
      server: I18n.T("settings.server.switcher.label"),
      thisComputer: I18n.T("server.thisComputer"),
      manageServers: I18n.T("settings.server.switcher.manage"),
      incompatible: I18n.T("session.error.incompatible"),
      authRequired: I18n.T("server.status.authentication"),
      connecting: I18n.T("plugin.details.connecting"),
      unreachable: I18n.T("settings.server.switcher.unreachable"),
    };

    const selected = selection.selected();
    const selectedKey = selected?.key;

    const selectOptions: UiSelectOption[] = servers.map((server) => ({
      value: server.key,
      label: formatOptionLabel(server, selection.health(server.key), labels),
    }));

    const children: UiNode[] = [];
    if (selected !== undefined) {
      children.push(
        ui.serverIndicator({
          ...serverIndicatorProps(selected, selection.health(selected.key)),
          key: `${prefix}-indicator`,
        }),
      );
    }

    children.push(
      ui.select({
        key: `${prefix}-select`,
        shrink: true,
        minW: 0,
        label: labels.server,
        value: selectedKey,
        options: selectOptions,
        onChange: view.Handler((ev) => {
          if (typeof ev.value === "string" && ev.value !== "" && ev.value !== selectedKey) {
            selection.select(ev.value);
          }
        }),
      }),
    );

    const Layout = ctx.GetService("Layout");
    children.push(
      ui.button({
        key: `${prefix}-manage`,
        variant: "ghost-muted",
        size: "small",
        text: labels.manageServers,
        onPress: view.Handler(() => {
          Layout.OpenSettings("servers");
        }),
      }),
    );

    return ui.row({ key: prefix, gap: 8, align: "center" }, children);
  });
}
