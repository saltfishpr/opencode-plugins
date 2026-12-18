import { serverIndicatorProps } from "./server-indicator";
import type { ServerSelection } from "./server-selection";

const ui = require("@opencode/ui");

/** Copy shown by the server switcher; override any field for page-specific wording. */
export interface ServerSwitcherLabels {
  readonly server: string;
  readonly thisComputer: string;
  readonly manageServers: string;
  readonly unreachable: string;
  readonly incompatible: string;
  readonly connecting: string;
  readonly authRequired: string;
}

export interface ServerSwitcherOptions {
  /** Server selection controller created with `createServerSelection(ctx)`. */
  readonly selection: ServerSelection;
  /** Stable key prefix for controls (defaults to `"oc-server-switcher"`). */
  readonly key?: string;
  /** Render even when only one server is listed; defaults to false (matching host behavior). */
  readonly alwaysShow?: boolean;
  /** Show a secondary button linking to Settings › Servers; defaults to true. */
  readonly showManageButton?: boolean;
  /** Override any localized label. */
  readonly labels?: Partial<ServerSwitcherLabels>;
}

function statusSuffix(
  server: ServerInfo,
  health: ServerHealth | null,
  labels: ServerSwitcherLabels,
): string | undefined {
  if (server.state === "incompatible" || health?.incompatible === true) return labels.incompatible;
  if (server.state === "auth") return labels.authRequired;
  if (server.state === "starting" || health?.checking === true) return labels.connecting;
  if (server.state === "failed" || server.state === "stopped" || health?.healthy === false) {
    return labels.unreachable;
  }
  return undefined;
}

function formatOptionLabel(server: ServerInfo, health: ServerHealth | null, labels: ServerSwitcherLabels): string {
  let text = server.name !== "" ? server.name : server.key;
  const hint = server.key === "local" && server.isLocal ? labels.thisComputer : server.label;
  if (hint && hint !== text) {
    text += ` · ${hint}`;
  }
  const status = statusSuffix(server, health, labels);
  if (status !== undefined) {
    text += ` (${status})`;
  }
  return text;
}

/**
 * Renders a native Psychoscript server switcher (`ui.serverIndicator` + `ui.select`)
 * suitable for `AddSettingsPage({ renderActions })` or a settings page header.
 */
export function renderServerSwitcher(ctx: WindowContext, view: View, options: ServerSwitcherOptions): UiNode | null {
  const { selection } = options;
  const servers = selection.list();
  if (options.alwaysShow !== true && servers.length <= 1) {
    return null;
  }

  const I18n = ctx.GetService("I18n");
  function t(key: string, fallback: string): string {
    const text = I18n.T(key);
    return text === key ? fallback : text;
  }
  const labels: ServerSwitcherLabels = {
    server: t("settings.server.switcher.label", "Server"),
    thisComputer: t("server.thisComputer", "This computer"),
    manageServers: t("settings.server.switcher.manage", "Manage servers…"),
    unreachable: t("settings.server.switcher.unreachable", "Unreachable"),
    incompatible: t("session.error.incompatible", "Incompatible"),
    connecting: t("plugin.details.connecting", "Connecting…"),
    authRequired: t("server.status.authentication", "Sign in required"),
    ...options.labels,
  };
  const prefix = options.key ?? "oc-server-switcher";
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

  if (options.showManageButton !== false) {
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
  }

  return ui.row({ key: prefix, gap: 8, align: "center" }, children);
}
