import { usePlugin, type IconName, type MountedSession } from "@opencode/plugin/gui";
import { createSignal, createUniqueId, For, Show } from "solid-js";

import { type definition, type GuiContext } from "../../../definition.js";
import type { DiffView, Target, ToolKind } from "./model.js";

function linesLabel(lines: readonly number[]): string {
  const head = lines
    .slice(0, 3)
    .map((line) => `:${line}`)
    .join(" ");
  return lines.length > 3 ? `${head} +${lines.length - 3}` : head;
}

function linesTitle(lines: readonly number[]): string {
  return lines.map((line) => `:${line}`).join(" ");
}

export function targetIcon(kind: ToolKind): IconName {
  return kind === "search" || kind === "execute" ? "folder" : "file-document";
}

export function openTarget(ctx: GuiContext, session: MountedSession, target: Target | undefined): void {
  if (target === undefined) return;

  const line = target.lines[0];
  ctx.links.open({
    href: line === undefined ? target.path : `${target.path}:${line}`,
    session,
  });
}

export function DiffFileRow(props: { target: Target; view: DiffView; session: MountedSession }) {
  const ctx = usePlugin<typeof definition>();
  const [expanded, setExpanded] = createSignal(false);
  const contentId = createUniqueId();

  return (
    <div class="acp-tl-file" data-expanded={expanded() ? "true" : undefined}>
      <div class="acp-tl-file-header">
        <button
          type="button"
          class="acp-tl-file-toggle"
          aria-expanded={expanded()}
          aria-controls={expanded() ? contentId : undefined}
          title={props.target.path}
          onClick={() => setExpanded((open) => !open)}
        >
          <ctx.ui.Icon name="file-document" size="small" class="acp-tl-file-icon" />
          <span class="acp-tl-file-path" dir="auto">
            <Show when={props.target.directory}>
              <span class="acp-tl-file-directory">{`\u202A${props.target.directory}\u202C`}</span>
            </Show>
            <span class="acp-tl-file-name">{props.target.name}</span>
          </span>
          <Show when={props.target.lines.length > 0}>
            <span class="acp-tl-file-lines" title={linesTitle(props.target.lines)}>
              {linesLabel(props.target.lines)}
            </span>
          </Show>
          <span class="acp-tl-file-counts">
            <Show when={props.view.additions > 0}>
              <span class="acp-tl-file-additions">{`+${props.view.additions}`}</span>
            </Show>
            <Show when={props.view.deletions > 0}>
              <span class="acp-tl-file-deletions">{`-${props.view.deletions}`}</span>
            </Show>
          </span>
          <ctx.ui.Icon name={expanded() ? "chevron-down" : "chevron-right"} size="small" class="acp-tl-file-chevron" />
        </button>
        <ctx.ui.Tooltip value={ctx.t("timeline.tool.openFile")} placement="top">
          <ctx.ui.IconButton
            icon="arrow-up-right"
            size="small"
            variant="ghost-muted"
            label={ctx.t("timeline.tool.openFile")}
            class="acp-tl-file-action"
            onClick={() => openTarget(ctx, props.session, props.target)}
          />
        </ctx.ui.Tooltip>
      </div>
      <Show when={expanded()}>
        <div id={contentId} class="acp-tl-diff-body" dir="ltr">
          <For each={props.view.rows}>
            {(row) => (
              <Show
                when={row.kind !== "skip"}
                fallback={
                  <div class="acp-tl-diff-skip" aria-hidden="true">
                    ⋯
                  </div>
                }
              >
                <div class="acp-tl-diff-row" data-kind={row.kind}>
                  <span class="acp-tl-diff-number">{row.oldLine ?? ""}</span>
                  <span class="acp-tl-diff-number">{row.newLine ?? ""}</span>
                  <span class="acp-tl-diff-sign">{row.kind === "add" ? "+" : row.kind === "delete" ? "-" : " "}</span>
                  <span class="acp-tl-diff-code">{row.text || " "}</span>
                </div>
              </Show>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function FileReferenceRow(props: { target: Target; icon: IconName; session: MountedSession }) {
  const ctx = usePlugin<typeof definition>();

  return (
    <button
      type="button"
      class="acp-tl-file acp-tl-file-reference"
      title={props.target.path}
      onClick={() => openTarget(ctx, props.session, props.target)}
    >
      <span class="acp-tl-file-header">
        <ctx.ui.Icon name={props.icon} size="small" class="acp-tl-file-icon" />
        <span class="acp-tl-file-path" dir="auto">
          <Show when={props.target.directory}>
            <span class="acp-tl-file-directory">{`\u202A${props.target.directory}\u202C`}</span>
          </Show>
          <span class="acp-tl-file-name">{props.target.name}</span>
        </span>
        <Show when={props.target.lines.length > 0}>
          <span class="acp-tl-file-lines" title={linesTitle(props.target.lines)}>
            {linesLabel(props.target.lines)}
          </span>
        </Show>
        <ctx.ui.Icon name="arrow-up-right" size="small" class="acp-tl-file-open" />
      </span>
    </button>
  );
}
