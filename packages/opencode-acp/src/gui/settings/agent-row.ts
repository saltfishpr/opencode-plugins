import type { AgentInfoSummary, AgentView, ProbedModelSummary } from "../types";
import type { AgentProbeUiState } from "./agent-probe";

const ui = require("@opencode/ui");

const MAX_TOOLTIP_MODELS = 12;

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
  if (info === null) return undefined;
  const label = info.title || info.name;
  if (!label) return undefined;
  return info.version ? `${label} v${info.version}` : label;
}

const AGENT_NAME = Object.freeze({
  size: 13,
  weight: "medium" as const,
  lineHeight: 16,
  tracking: -0.04,
  color: "text-chrome" as const,
  truncate: true,
});
const AGENT_CMD = Object.freeze({ size: 12, mono: true, color: "text-muted" as const, truncate: true });
const STATUS_TEXT = Object.freeze({ size: 12, color: "text-muted" as const, noWrap: true });
const PROBE_ERR_TEXT = Object.freeze({ size: 12, color: "status-danger" as const, truncate: true });
const TOOLTIP_HEADER = Object.freeze({ size: 12, weight: "medium" as const, color: "text-chrome" as const });
const TOOLTIP_ITEM = Object.freeze({ size: 12, color: "text-base" as const });
const TOOLTIP_MUTED = Object.freeze({ size: 11, color: "text-faint" as const });

function renderProbeTooltipContent(I18n: I18nService, ok: Extract<AgentProbeUiState, { status: "ok" }>): UiNode {
  if (ok.models.length === 0) {
    return ui.text(I18n.T("probe.noModelsHint"), TOOLTIP_MUTED, { wrap: true, maxW: 240 });
  }
  const header = formatAgentInfo(ok.agentInfo);
  const { visible, remaining } = selectTooltipModels(ok.models, ok.defaultModel);
  const lines: UiNode[] = [];
  if (header !== undefined) {
    lines.push(ui.text(header, TOOLTIP_HEADER));
  }
  for (const model of visible) {
    const isDefault = model.id === ok.defaultModel;
    const text = isDefault ? `${model.name || model.id} · ${I18n.T("probe.defaultModel")}` : model.name || model.id;
    lines.push(ui.text(text, TOOLTIP_ITEM, { truncate: true }));
  }
  if (remaining > 0) {
    lines.push(ui.text(I18n.T("probe.modelsMore", { count: remaining }), TOOLTIP_MUTED));
  }
  return ui.col({ gap: 3, maxW: 280 }, lines);
}

interface AgentRowProps {
  readonly serverKey: string;
  readonly agent: AgentView;
  readonly pending: boolean;
  readonly probeSupported: boolean;
  readonly probe: AgentProbeUiState | undefined;
  onRecheck(): void;
  onMenu(anchor: string): Promise<void>;
}

export function renderAgentRow(view: View, I18n: I18nService, props: AgentRowProps): UiNode {
  const { agent, serverKey, pending, probeSupported, probe } = props;
  const command = [agent.command, ...agent.args].join(" ");
  const probeError = agent.enabled && probeSupported && probe?.status === "error" ? probe.error : undefined;

  const leftChildren: UiNode[] = [
    ui.text(agent.name, AGENT_NAME, { dir: "auto", help: agent.name, helpSide: "bottom" }),
    ui.text(command, AGENT_CMD, { dir: "auto", help: command, helpSide: "bottom" }),
  ];

  if (probeError !== undefined) {
    leftChildren.push(ui.text(probeError, PROBE_ERR_TEXT, { dir: "auto", help: probeError, helpSide: "bottom" }));
  }

  const actionChildren: UiNode[] = [];

  if (!agent.enabled) {
    actionChildren.push(ui.badge({ text: I18n.T("probe.disabled") }));
  } else if (probeSupported) {
    if (probe?.status === "probing") {
      actionChildren.push(
        ui.row({ gap: 6, align: "center" }, [ui.loader({ size: 12 }), ui.text(I18n.T("probe.checking"), STATUS_TEXT)]),
      );
    } else if (probe?.status === "ok") {
      actionChildren.push(
        ui.row({ gap: 5, align: "center" }, [
          ui.box({ w: 6, h: 6, radius: 3, fill: "status-success" }),
          ui.text(I18n.T("probe.ready"), STATUS_TEXT, { color: "status-success" }),
        ]),
      );
      actionChildren.push(
        ui.tooltip({ key: `acp-models-tooltip-${serverKey}:${agent.id}`, side: "bottom" }, [
          ui.button({
            key: `acp-models-${agent.id}`,
            text: I18n.T("probe.modelCount", { count: probe.models.length }),
            icon: "models",
            variant: "ghost-muted",
            size: "small",
          }),
          renderProbeTooltipContent(I18n, probe),
        ]),
      );
    } else if (probe?.status === "error") {
      actionChildren.push(
        ui.row({ gap: 5, align: "center" }, [
          ui.box({ w: 6, h: 6, radius: 3, fill: "status-danger" }),
          ui.text(I18n.T("probe.failed"), STATUS_TEXT, { color: "status-danger" }),
        ]),
      );
      actionChildren.push(
        ui.iconButton({
          key: `acp-recheck-${agent.id}`,
          icon: "refresh",
          variant: "ghost-muted",
          size: "small",
          label: I18n.T("probe.recheck"),
          help: I18n.T("probe.recheck"),
          disabled: pending,
          onPress: view.Handler(props.onRecheck),
        }),
      );
    }
  }

  const menuAnchor = `acp-agent-menu-${agent.id}`;
  actionChildren.push(
    ui.iconButton({
      key: menuAnchor,
      icon: "outline-dots",
      variant: "ghost-muted",
      size: "small",
      label: I18n.T("more", { name: agent.name }),
      disabled: pending,
      menuTrigger: true,
      onPress: view.Handler(() => props.onMenu(menuAnchor)),
    }),
  );

  return ui.row({ key: `acp-agent-row-${agent.id}`, w: "full", gap: 16, align: "center", py: 10 }, [
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, leftChildren),
    ui.row({ gap: 8, align: "center", shrink: false }, actionChildren),
  ]);
}
