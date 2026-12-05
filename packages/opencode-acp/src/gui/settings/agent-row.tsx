import { usePlugin } from "@opencode/plugin/gui";
import type { AgentView } from "../../rpc.js";
import { definition } from "../definition.js";

export function AgentRow(props: {
  agent: AgentView;
  pending: boolean;
  onEdit(): void;
  onToggle(): void;
  onRemove(): void;
}) {
  const ctx = usePlugin<typeof definition>();
  const command = () => [props.agent.command, ...props.agent.args].join(" ");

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
        <ctx.ui.Menu
          label={ctx.t("more", { name: props.agent.name })}
          disabled={props.pending}
          items={[
            { label: ctx.t("edit"), onSelect: props.onEdit },
            { label: ctx.t(props.agent.enabled ? "disable" : "enable"), onSelect: props.onToggle },
            { type: "separator" as const },
            { label: ctx.t("remove"), onSelect: props.onRemove },
          ]}
        />
      </div>
    </ctx.ui.SettingsRow>
  );
}
