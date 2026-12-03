import { For, Show } from "solid-js";
import type { GuiContext } from "../definition.js";
import type { SessionOptionView, SessionStateView } from "../../rpc.js";

export type { SessionOptionView, SessionStateView } from "../../rpc.js";

export type SessionSubagentState = "running" | "idle" | "requires_action" | "unknown";

export interface SessionSubagentView {
  readonly sessionID: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly state: SessionSubagentState;
}

export interface AcpPillMenuProps {
  readonly ctx: GuiContext;
  readonly state?: SessionStateView;
  readonly failed?: boolean;
  readonly saving?: boolean;
  readonly subagents?: readonly SessionSubagentView[];
  onChange?(configID: string, value: string | boolean): void;
}

/** Model and thinking level belong to the model picker, not the pill. */
function isSessionOption(option: SessionOptionView): boolean {
  return (
    option.id !== "model" &&
    option.id !== "thought_level" &&
    option.category !== "model" &&
    option.category !== "thought_level"
  );
}

export function AcpPillMenu(props: AcpPillMenuProps) {
  const ctx = props.ctx;
  const options = () => (props.state?.options ?? []).filter(isSessionOption);
  const subagents = () => props.subagents ?? [];
  const optionLabel = (option: SessionOptionView) => (option.id === "__mode" ? ctx.t("pill.mode") : option.name);

  return (
    <div class="acp-pill">
      <Show
        when={props.state}
        fallback={
          <p class="acp-pill-message" role="status">
            <Show when={props.failed} fallback={<ctx.ui.Loader size="small" />}>
              {ctx.t("pill.failed")}
            </Show>
          </p>
        }
      >
        {(view: () => SessionStateView) => (
          <Show
            when={view().status === "ready"}
            fallback={
              <p class="acp-pill-message" role="status">
                {ctx.t(`pill.status.${view().status}`)}
                <Show when={view().reason}>{(reason: () => string) => <> · {ctx.t(`pill.reason.${reason()}`)}</>}</Show>
              </p>
            }
          >
            <div class="acp-pill-options">
              <Show when={options().length > 0} fallback={<p class="acp-pill-message">{ctx.t("pill.noOptions")}</p>}>
                <For each={options()}>
                  {(option) => (
                    <div class="acp-pill-field">
                      <div class="acp-pill-copy">
                        <span class="acp-pill-label">{optionLabel(option)}</span>
                        <Show when={option.description}>
                          {(text: () => string) => <span class="acp-pill-description">{text()}</span>}
                        </Show>
                      </div>
                      <Show
                        when={option.type === "select"}
                        fallback={
                          <ctx.ui.Switch
                            checked={option.current === true}
                            disabled={props.saving}
                            label={optionLabel(option)}
                            hideLabel
                            onChange={(checked) => props.onChange?.(option.id, checked)}
                          />
                        }
                      >
                        <ctx.ui.Select
                          label={optionLabel(option)}
                          value={typeof option.current === "string" ? option.current : undefined}
                          options={(option.values ?? []).map((item) => ({ label: item.name, value: item.value }))}
                          disabled={props.saving}
                          placement="bottom-end"
                          onChange={(value) => props.onChange?.(option.id, value)}
                        />
                      </Show>
                    </div>
                  )}
                </For>
              </Show>
            </div>
            <Show when={subagents().length > 0}>
              <>
                <div class="acp-pill-divider" aria-hidden="true" />
                <section class="acp-pill-section">
                  <span class="acp-pill-section-title">{ctx.t("pill.subagentSection")}</span>
                  <For each={subagents()}>
                    {(subagent) => (
                      <div class="acp-pill-subagent">
                        <div class="acp-pill-copy">
                          <span class="acp-pill-label" dir="auto">
                            {subagent.title ?? subagent.description ?? subagent.sessionID}
                          </span>
                          <Show when={subagent.title !== null && subagent.description !== null}>
                            <span class="acp-pill-description" dir="auto">
                              {subagent.description}
                            </span>
                          </Show>
                        </div>
                        <span class={`acp-pill-state acp-pill-state-${subagent.state}`}>
                          {ctx.t(`pill.subagent.${subagent.state}`)}
                        </span>
                      </div>
                    )}
                  </For>
                </section>
              </>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
}
