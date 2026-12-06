import { usePlugin } from "@opencode/plugin/gui";
import { For, Match, Show, Switch } from "solid-js";
import type { AgentInfoSummary, AgentView, ProbedModelSummary } from "../../rpc.js";
import { definition } from "../definition.js";

const MAX_TOOLTIP_MODELS = 12;

export type AgentProbeUiState =
  | { readonly status: "probing" }
  | {
      readonly status: "ok";
      readonly probedAt: number;
      readonly models: readonly ProbedModelSummary[];
      readonly defaultModel: string | null;
      readonly agentInfo: AgentInfoSummary | null;
    }
  | { readonly status: "error"; readonly error: string; readonly probedAt?: number };

function selectTooltipModels(
  models: readonly ProbedModelSummary[],
  defaultModel: string | null,
): { visible: readonly ProbedModelSummary[]; remaining: number } {
  if (models.length <= MAX_TOOLTIP_MODELS) return { visible: models, remaining: 0 };
  const defaultIdx = defaultModel ? models.findIndex((model) => model.id === defaultModel) : -1;
  const visible =
    defaultIdx >= MAX_TOOLTIP_MODELS
      ? [models[defaultIdx]!, ...models.slice(0, MAX_TOOLTIP_MODELS - 1)]
      : models.slice(0, MAX_TOOLTIP_MODELS);
  return { visible, remaining: models.length - visible.length };
}

function formatAgentInfo(info: AgentInfoSummary | null): string | undefined {
  if (!info) return undefined;
  const label = info.title || info.name;
  if (!label) return undefined;
  return info.version ? `${label} v${info.version}` : label;
}

export function AgentRow(props: {
  agent: AgentView;
  pending: boolean;
  probe: AgentProbeUiState | undefined;
  probeSupported: boolean;
  onEdit(): void;
  onToggle(): void;
  onRemove(): void;
  onReprobe(): void;
}) {
  const ctx = usePlugin<typeof definition>();
  const command = () => [props.agent.command, ...props.agent.args].join(" ");
  const probeError = () =>
    props.agent.enabled && props.probeSupported && props.probe?.status === "error" ? props.probe.error : undefined;

  const menuItems = () => [
    { label: ctx.t("edit"), onSelect: props.onEdit },
    { label: ctx.t(props.agent.enabled ? "disable" : "enable"), onSelect: props.onToggle },
    ...(props.probeSupported
      ? [
          {
            label: ctx.t("probe.recheck"),
            icon: "refresh" as const,
            disabled: !props.agent.enabled || props.probe?.status === "probing",
            onSelect: props.onReprobe,
          },
        ]
      : []),
    { type: "separator" as const },
    { label: ctx.t("remove"), onSelect: props.onRemove },
  ];

  return (
    <ctx.ui.SettingsRow
      title={<bdi class="acp-agent-name">{props.agent.name}</bdi>}
      description={
        <div class="acp-agent-description">
          <code class="acp-agent-command" title={command()} dir="auto">
            {command()}
          </code>
          <Show when={probeError()}>
            {(error: () => string) => (
              <ctx.ui.Tooltip
                placement="bottom"
                value={
                  <div class="acp-probe-error-tooltip" dir="auto">
                    {error()}
                  </div>
                }
              >
                <button type="button" class="acp-agent-probe-error" dir="auto">
                  {error()}
                </button>
              </ctx.ui.Tooltip>
            )}
          </Show>
        </div>
      }
    >
      <div class="acp-agent-actions">
        <Show
          when={props.agent.enabled}
          fallback={
            <span class="acp-agent-status" data-status="disabled">
              {ctx.t("probe.disabled")}
            </span>
          }
        >
          <Show when={props.probeSupported}>
            <Switch>
              <Match when={props.probe?.status === "probing"}>
                <span class="acp-agent-status" data-status="probing">
                  <ctx.ui.Loader size="small" />
                  <span>{ctx.t("probe.checking")}</span>
                </span>
              </Match>
              <Match when={props.probe?.status === "ok" ? props.probe : undefined}>
                {(ok: () => Extract<AgentProbeUiState, { status: "ok" }>) => {
                  const selection = () => selectTooltipModels(ok().models, ok().defaultModel);
                  const header = () => formatAgentInfo(ok().agentInfo);
                  return (
                    <>
                      <span class="acp-agent-status" data-status="ok">
                        <span class="acp-agent-status-dot" aria-hidden="true" />
                        <span>{ctx.t("probe.ready")}</span>
                      </span>
                      <ctx.ui.Tooltip
                        placement="bottom"
                        value={
                          <Show when={ok().models.length > 0} fallback={ctx.t("probe.noModelsHint")}>
                            <div class="acp-probe-tooltip">
                              <Show when={header()}>
                                {(text: () => string) => <div class="acp-probe-tooltip-header">{text()}</div>}
                              </Show>
                              <ul class="acp-probe-tooltip-list">
                                <For each={selection().visible}>
                                  {(model) => (
                                    <li class="acp-probe-tooltip-item">
                                      <span>{model.name || model.id}</span>
                                      <Show when={model.id === ok().defaultModel}>
                                        <span class="acp-probe-tooltip-default">
                                          {` · ${ctx.t("probe.defaultModel")}`}
                                        </span>
                                      </Show>
                                    </li>
                                  )}
                                </For>
                              </ul>
                              <Show when={selection().remaining > 0}>
                                <div class="acp-probe-tooltip-more">
                                  {ctx.t("probe.modelsMore", { count: selection().remaining })}
                                </div>
                              </Show>
                            </div>
                          </Show>
                        }
                      >
                        <ctx.ui.Button
                          variant="ghost-muted"
                          size="small"
                          icon="models"
                          class="acp-agent-models-trigger"
                        >
                          {ctx.plural("probe.modelCount", ok().models.length)}
                        </ctx.ui.Button>
                      </ctx.ui.Tooltip>
                    </>
                  );
                }}
              </Match>
              <Match when={props.probe?.status === "error"}>
                <span class="acp-agent-status" data-status="error">
                  <span class="acp-agent-status-dot" aria-hidden="true" />
                  <span>{ctx.t("probe.failed")}</span>
                </span>
                <ctx.ui.Tooltip value={ctx.t("probe.recheck")} placement="bottom">
                  <ctx.ui.IconButton
                    icon="refresh"
                    size="small"
                    variant="ghost-muted"
                    label={ctx.t("probe.recheck")}
                    disabled={props.pending}
                    onClick={props.onReprobe}
                  />
                </ctx.ui.Tooltip>
              </Match>
            </Switch>
          </Show>
        </Show>
        <ctx.ui.Menu label={ctx.t("more", { name: props.agent.name })} disabled={props.pending} items={menuItems()} />
      </div>
    </ctx.ui.SettingsRow>
  );
}
