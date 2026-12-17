import { usePlugin, type IconName } from "@opencode/plugin/gui";
import { createMemo, createSignal, For, Index, Match, Show, Switch, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";

import type { ContentBlockDto } from "../../../../rpc.js";
import { ToolCallRenderer, type definition, type GuiContext, type ToolCallProps } from "../../../definition.js";
import { ContentBlockChip } from "../content-chip.js";
import { DiffFileRow, FileReferenceRow, openTarget, targetIcon } from "./file-rows.js";
import { buildToolCallView, type Target, type ToolCallBlock, type ToolCallView, type ToolKind } from "./model.js";

export function render(props: ToolCallProps): JSX.Element {
  const ctx = usePlugin<typeof definition>();
  const renderer = () => ctx.list(ToolCallRenderer).find((entry) => entry.agentId === props.agentId)?.render;
  return <Dynamic component={renderer() ?? DefaultToolCall} {...props} />;
}

const TOOL_KIND_ICONS: Record<ToolKind, IconName> = {
  read: "file-document",
  edit: "code-lines",
  delete: "trash",
  move: "arrow-right",
  search: "magnifying-glass-menu",
  execute: "terminal",
  think: "outline-brain",
  fetch: "select-element",
  switch_mode: "selector",
  other: "code",
};

function kindLabel(ctx: GuiContext, kind: ToolKind): string {
  switch (kind) {
    case "read":
      return ctx.t("timeline.tool.kind.read");
    case "edit":
      return ctx.t("timeline.tool.kind.edit");
    case "delete":
      return ctx.t("timeline.tool.kind.delete");
    case "move":
      return ctx.t("timeline.tool.kind.move");
    case "search":
      return ctx.t("timeline.tool.kind.search");
    case "execute":
      return ctx.t("timeline.tool.kind.execute");
    case "think":
      return ctx.t("timeline.tool.kind.think");
    case "fetch":
      return ctx.t("timeline.tool.kind.fetch");
    case "switch_mode":
      return ctx.t("timeline.tool.kind.switchMode");
    case "other":
      return ctx.t("timeline.tool.default");
  }
}

function targetSummary(ctx: GuiContext, targets: readonly Target[], title: string): string | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length > 1) {
    const label = ctx.plural("timeline.tool.fileCount", targets.length);
    return title.includes(label) ? undefined : label;
  }

  const target = targets[0];
  if (target === undefined) return undefined;
  if (title.includes(target.path) || (target.name.length > 0 && title.includes(target.name))) {
    return target.directory.length > 0 ? target.directory : undefined;
  }
  return target.name.length > 0 ? target.name : target.display || undefined;
}

function targetArgs(targets: readonly Target[]): string | undefined {
  if (targets.length !== 1) return undefined;
  const target = targets[0];
  if (target === undefined || target.lines.length === 0) return undefined;

  const head = target.lines
    .slice(0, 2)
    .map((line) => `:${line}`)
    .join(" ");
  return target.lines.length > 2 ? `${head} +${target.lines.length - 2}` : head;
}

function ErrorCard(props: { message: string }) {
  const ctx = usePlugin<typeof definition>();
  return (
    <div class="acp-tl-error-card" role="alert">
      <div class="acp-tl-error-card-title">{ctx.t("timeline.tool.error")}</div>
      <pre class="acp-tl-error-card-body" dir="auto">
        {props.message}
      </pre>
    </div>
  );
}

function locationSummary(ctx: GuiContext, targets: readonly Target[]): string | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length > 1) return ctx.plural("timeline.tool.fileCount", targets.length);

  const target = targets[0];
  if (target === undefined) return undefined;
  return target.display || target.name || undefined;
}

interface ToolCallPresentation {
  readonly title?: (fallback: string, view: ToolCallView) => string;
  readonly subtitle?: (fallback: string | undefined, view: ToolCallView, title: string) => string | undefined;
}

function ToolCallRow(props: ToolCallProps & { readonly presentation?: ToolCallPresentation }) {
  const ctx = usePlugin<typeof definition>();
  const item = () => props.item;
  const status = () => item().status;
  const failed = () => status() === "failed";
  const active = () => status() === "pending" || status() === "in_progress";
  const view = createMemo(() => buildToolCallView(item(), props.session.directory));
  const title = createMemo(() => {
    const value = item().title?.trim();
    const fallback = value !== undefined && value.length > 0 ? value : kindLabel(ctx, view().kind);
    return props.presentation?.title !== undefined ? props.presentation.title(fallback, view()) : fallback;
  });
  const subtitle = createMemo(() => {
    const fallback = targetSummary(ctx, view().targets, title());
    return props.presentation?.subtitle !== undefined
      ? props.presentation.subtitle(fallback, view(), title())
      : fallback;
  });
  const args = createMemo(() => targetArgs(view().targets));
  const canExpand = () => view().blocks.length > 0;
  const [userExpanded, setUserExpanded] = createSignal<boolean>();
  const expanded = () => canExpand() && (userExpanded() ?? failed());

  function contentBlock(block: ContentBlockDto): JSX.Element {
    switch (block.type) {
      case "text":
        return <ctx.ui.Code content={block.text} class="acp-tl-code" />;
      case "image":
        return (
          <img
            class="acp-tl-tool-media"
            src={`data:${block.mimeType};base64,${block.data}`}
            alt={ctx.t("timeline.attachment.image")}
          />
        );
      case "audio":
        return (
          <audio
            class="acp-tl-tool-media"
            controls
            preload="none"
            src={`data:${block.mimeType};base64,${block.data}`}
            aria-label={ctx.t("timeline.attachment.audio")}
          />
        );
      case "resource": {
        const resource = block.resource;
        return (
          <>
            <ContentBlockChip block={block} />
            {"text" in resource && <ctx.ui.Code content={resource.text} class="acp-tl-code" />}
          </>
        );
      }
      case "resource_link":
        return <ContentBlockChip block={block} />;
    }
  }

  function terminalChip(terminalId: string): JSX.Element {
    return (
      <span class="acp-content-chip">
        <ctx.ui.Icon name="terminal" size="small" />
        <span>{ctx.t("timeline.tool.terminal")}</span>
        <span class="acp-content-chip-label" dir="auto" title={terminalId}>
          {terminalId}
        </span>
      </span>
    );
  }

  function sessionChip(sessionId: string): JSX.Element {
    return (
      <span class="acp-content-chip">
        <ctx.ui.Icon name="sessions-stack" size="small" />
        <span>{ctx.t("timeline.tool.session")}</span>
        <span class="acp-content-chip-label" dir="auto" title={sessionId}>
          {sessionId}
        </span>
      </span>
    );
  }

  function renderBlock(block: ToolCallBlock): JSX.Element {
    switch (block.type) {
      case "error":
        return <ErrorCard message={block.message} />;
      case "diff":
        return <DiffFileRow target={block.target} view={block.view} session={props.session} />;
      case "content":
        return <div class="acp-tl-tool-section">{contentBlock(block.block)}</div>;
      case "terminal":
        return <div class="acp-tl-tool-section">{terminalChip(block.terminalId)}</div>;
      case "session":
        return <div class="acp-tl-tool-section">{sessionChip(block.sessionId)}</div>;
      case "files":
        return (
          <div class="acp-tl-file-list">
            <For each={block.targets}>
              {(target) => <FileReferenceRow target={target} icon={targetIcon(view().kind)} session={props.session} />}
            </For>
          </div>
        );
    }
  }

  return (
    <div
      class="acp-tl-collapsible"
      data-kind="tool"
      data-status={status() ?? undefined}
      data-expanded={expanded() ? "true" : undefined}
    >
      <div class="acp-tl-trigger-row">
        <button
          type="button"
          class="acp-tl-trigger"
          disabled={!canExpand()}
          aria-expanded={canExpand() ? expanded() : undefined}
          onClick={() => setUserExpanded(!expanded())}
        >
          <span class="acp-tl-tool-indicator" aria-hidden="true">
            <Switch fallback={<ctx.ui.Icon name={TOOL_KIND_ICONS[view().kind]} size="small" />}>
              <Match when={active()}>
                <ctx.ui.Loader size="small" />
              </Match>
            </Switch>
          </span>
          <span class="acp-tl-trigger-title" title={title()} dir="auto">
            {title()}
          </span>
          <Show when={subtitle()}>
            {(value: () => string) => (
              <span class="acp-tl-trigger-subtitle" title={value()} dir="auto">
                {value()}
              </span>
            )}
          </Show>
          <Show when={args()}>{(value: () => string) => <span class="acp-tl-trigger-args">{value()}</span>}</Show>
          <Show when={failed()}>
            <span class="acp-tl-tool-failed">{ctx.t("timeline.tool.failed")}</span>
          </Show>
          <Show when={canExpand()}>
            <ctx.ui.Icon
              name={expanded() ? "chevron-down" : "chevron-right"}
              size="small"
              class="acp-tl-trigger-chevron"
            />
          </Show>
        </button>
        <Show when={view().targets.length > 0}>
          <ctx.ui.Tooltip value={ctx.t("timeline.tool.openFile")} placement="top">
            <ctx.ui.IconButton
              icon="arrow-up-right"
              size="small"
              variant="ghost-muted"
              label={ctx.t("timeline.tool.openFile")}
              class="acp-tl-trigger-action"
              onClick={() => openTarget(ctx, props.session, view().targets[0])}
            />
          </ctx.ui.Tooltip>
        </Show>
      </div>
      <Show when={expanded()}>
        <div class="acp-tl-tool-body acp-tl-rail">
          <Index each={view().blocks}>{(block) => renderBlock(block())}</Index>
        </div>
      </Show>
    </div>
  );
}

export function DefaultToolCall(props: ToolCallProps) {
  return <ToolCallRow {...props} />;
}

export function AgyToolCall(props: ToolCallProps) {
  const ctx = usePlugin<typeof definition>();
  return (
    <ToolCallRow
      {...props}
      presentation={{
        title: (fallback, view) => (view.kind === "read" ? kindLabel(ctx, view.kind) : fallback),
        subtitle: (fallback, view) => (view.kind === "read" ? locationSummary(ctx, view.targets) : fallback),
      }}
    />
  );
}
