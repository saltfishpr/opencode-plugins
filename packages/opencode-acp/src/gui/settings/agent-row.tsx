import { usePlugin } from "@opencode/plugin/gui";
import { Show } from "solid-js";
import type { AgentView } from "../../rpc.js";
import { definition } from "../definition.js";

export function AgentRow(props: {
  agent: AgentView;
  pending: boolean;
  onEdit(): void;
  onToggle(): void;
  onRemove(): void;
  onModeChange(mode: string): void;
  onRefresh(): void;
}) {
  const ctx = usePlugin<typeof definition>();
  const command = () => [props.agent.command, ...props.agent.args].join(" ");
  const status = () =>
    props.agent.status === "failed" && props.agent.failure.length > 0
      ? ctx.t(`failure.${props.agent.failure}`)
      : ctx.t(`status.${props.agent.status}`);

  return (
    <ctx.ui.SettingsRow
      title={<bdi class="acp-agent-name">{props.agent.name}</bdi>}
      description={
        <code class="acp-agent-command" title={command()} dir="auto">
          {command()}
        </code>
      }
    >
      <div class="acp-agent-actions">
        <span class="acp-agent-status">{status()}</span>
        <Show when={props.agent.modes.length > 0}>
          <ctx.ui.Select
            label={ctx.t("mode")}
            value={props.agent.defaultMode || undefined}
            options={props.agent.modes.map((mode) => ({ label: mode.name, value: mode.value }))}
            placeholder={ctx.t("modePlaceholder")}
            disabled={props.pending}
            onChange={props.onModeChange}
          />
        </Show>
        <ctx.ui.Menu
          label={ctx.t("more", { name: props.agent.name })}
          disabled={props.pending}
          items={[
            { label: ctx.t("edit"), onSelect: props.onEdit },
            {
              label: ctx.t("refresh"),
              onSelect: props.onRefresh,
              disabled: !props.agent.enabled,
            },
            {
              label: ctx.t(props.agent.enabled ? "disable" : "enable"),
              onSelect: props.onToggle,
            },
            { type: "separator" as const },
            { label: ctx.t("remove"), onSelect: props.onRemove },
          ]}
        />
      </div>
    </ctx.ui.SettingsRow>
  );
}
