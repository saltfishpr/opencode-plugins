import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Style, usePlugin, type ServerRef } from "@opencode/plugin/gui";
import { For, Show } from "solid-js";

import css from "./server-switcher.css?inline";

/** The copy the switcher shows; override any entry when a page words it differently. */
export interface ServerSwitcherLabels {
  readonly server: string;
  readonly thisComputer: string;
  readonly manageServers: string;
  readonly unreachable: string;
  readonly incompatible: string;
}

const EN: ServerSwitcherLabels = {
  server: "Server",
  thisComputer: "This computer",
  manageServers: "Manage servers…",
  unreachable: "Unreachable",
  incompatible: "Incompatible",
};

const ZH: ServerSwitcherLabels = {
  server: "服务器",
  thisComputer: "此电脑",
  manageServers: "管理服务器…",
  unreachable: "无法连接",
  incompatible: "版本不兼容",
};

export interface ServerSwitcherProps {
  /** Servers to offer; defaults to every server the app lists. */
  readonly ids?: readonly string[];
  /** The server shown as selected. */
  readonly selected?: string;
  /** Receives the id the user picks. */
  onSelect(id: string): void;
  /** Render with a single server too; defaults to hiding, as the host does. */
  readonly alwaysShow?: boolean;
  readonly labels?: Partial<ServerSwitcherLabels>;
}

function defaultLabels(locale: string): ServerSwitcherLabels {
  return locale.toLowerCase().startsWith("zh") ? ZH : EN;
}

export function ServerSwitcher(props: ServerSwitcherProps) {
  const ctx = usePlugin();
  // Every server-scoped settings page needs these rules; the registry withdraws them with this render.
  ctx.add(Style, css);

  const ids = () => props.ids ?? ctx.servers.list();
  const labels = (): ServerSwitcherLabels => ({ ...defaultLabels(ctx.locale.locale()), ...props.labels });
  const server = () => ctx.servers.get(props.selected ?? "");
  const status = (server: ServerRef | undefined) => {
    if (server?.compatible === false) return "incompatible";
    return server?.connected ? "online" : "offline";
  };
  const statusText = (server: ServerRef | undefined) => {
    const state = status(server);
    if (state === "incompatible") return labels().incompatible;
    return state === "offline" ? labels().unreachable : undefined;
  };

  // The SDK's Menu only accepts text and leading icons. Use the same primitive as Providers for radio rows.
  return (
    <Show when={props.alwaysShow === true || ids().length > 1}>
      <DropdownMenu placement="bottom-end" gutter={6} modal={false}>
        <DropdownMenu.Trigger
          class="oc-server-switcher"
          data-component="button-v2"
          data-variant="outline"
          data-size="small"
        >
          <span class="oc-server-dot" data-status={status(server())} aria-hidden="true" />
          <span class="oc-server-label">{labels().server}</span>
          <bdi class="oc-server-name">{server()?.name ?? props.selected}</bdi>
          <Show when={statusText(server())}>{(text: () => string) => <span class="sr-only">{text()}</span>}</Show>
          <ctx.ui.Icon name="chevron-down" class="oc-server-chevron" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="oc-server-menu" data-component="menu-v2-content" data-appearance="compact">
            <DropdownMenu.RadioGroup value={props.selected} onChange={props.onSelect}>
              <For each={ids()}>
                {(id) => {
                  const option = () => ctx.servers.get(id);
                  const name = () => option()?.name ?? id;
                  return (
                    <DropdownMenu.RadioItem
                      value={id}
                      textValue={name()}
                      closeOnSelect
                      data-component="menu-v2-item"
                      data-appearance="compact"
                    >
                      <span data-slot="menu-v2-item-content">
                        <span class="oc-server-dot" data-status={status(option())} aria-hidden="true" />
                        <span class="oc-server-option">
                          <bdi class="oc-server-name">{name()}</bdi>
                          <Show when={option()?.local}>
                            <span class="oc-server-label">· {labels().thisComputer}</span>
                          </Show>
                        </span>
                        <Show when={statusText(option())}>
                          {(text: () => string) => <span class="oc-server-status">{text()}</span>}
                        </Show>
                      </span>
                      <DropdownMenu.ItemIndicator forceMount data-slot="menu-v2-item-indicator">
                        <ctx.ui.Icon name="check" size="small" />
                      </DropdownMenu.ItemIndicator>
                    </DropdownMenu.RadioItem>
                  );
                }}
              </For>
            </DropdownMenu.RadioGroup>
            <DropdownMenu.Separator data-slot="menu-v2-separator" data-appearance="compact" />
            <DropdownMenu.Item
              data-component="menu-v2-item"
              data-appearance="compact"
              onSelect={() => ctx.layout.settings("servers")}
            >
              <span data-slot="menu-v2-item-content">
                <ctx.ui.Icon name="server" class="oc-server-chevron" />
                {labels().manageServers}
              </span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </Show>
  );
}
