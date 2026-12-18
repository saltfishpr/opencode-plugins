import { makeDiffCacheKey } from "../resources/diff";
import { makeDiffExpandKey, makeToolExpandKey } from "../store/scope-keys";
import type { TimelineToolCallItemDto } from "../types";
import { CONTENT_CHIP_STYLE, fileIcon, renderContentBlock } from "./content-block";
import type { TimelineRenderContext } from "./timeline-context";
import { buildToolCallView, inferDiffStatus, type Target, type ToolKind } from "./tool-call-model";

export {
  buildToolCallView,
  toolCallExpandVersion,
  type Target,
  type ToolCallBlock,
  type ToolCallView,
  type ToolKind,
} from "./tool-call-model";

const ui = require("@opencode/ui");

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

const TITLE_TEXT = Object.freeze({ size: 12, weight: "medium" as const, color: "text-base" as const, truncate: true });
const SUBTITLE_TEXT = Object.freeze({ size: 12, color: "text-muted" as const, truncate: true });
const ARGS_TEXT = Object.freeze({ size: 11, mono: true, color: "text-muted" as const, noWrap: true });
const ERROR_CARD_STYLE = Object.freeze({
  w: "full" as const,
  pad: 10,
  radius: 6,
  gap: 4,
  fill: "status-danger-bg" as const,
  border: "status-danger" as const,
  borderWidth: 1,
});

function kindLabel(I18n: I18nService, kind: ToolKind): string {
  switch (kind) {
    case "read":
      return I18n.T("timeline.tool.kind.read");
    case "edit":
      return I18n.T("timeline.tool.kind.edit");
    case "delete":
      return I18n.T("timeline.tool.kind.delete");
    case "move":
      return I18n.T("timeline.tool.kind.move");
    case "search":
      return I18n.T("timeline.tool.kind.search");
    case "execute":
      return I18n.T("timeline.tool.kind.execute");
    case "think":
      return I18n.T("timeline.tool.kind.think");
    case "fetch":
      return I18n.T("timeline.tool.kind.fetch");
    case "switch_mode":
      return I18n.T("timeline.tool.kind.switchMode");
    case "other":
      return I18n.T("timeline.tool.default");
  }
}

function agyLocationSummary(I18n: I18nService, targets: readonly Target[]): string | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length > 1) return I18n.T("timeline.tool.fileCount", { count: targets.length });

  const target = targets[0];
  if (target === undefined) return undefined;
  return target.display || target.name || undefined;
}

export function toolCallBlockKeyPrefix(seq: number): string {
  return `acp-tool-${seq}-`;
}

function toolCallBlockKey(seq: number, index: number): string {
  return `${toolCallBlockKeyPrefix(seq)}blk-${index}`;
}

function targetSummary(I18n: I18nService, targets: readonly Target[], title: string): string | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length > 1) {
    const label = I18n.T("timeline.tool.fileCount", { count: targets.length });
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

function linesLabel(lines: readonly number[]): string {
  const head = lines
    .slice(0, 3)
    .map((line) => `:${line}`)
    .join(" ");
  return lines.length > 3 ? `${head} +${lines.length - 3}` : head;
}

function targetIcon(kind: ToolKind, target: Target): IconName {
  return kind === "search" || kind === "execute" ? "folder" : fileIcon(target.name);
}

function openTarget(Links: LinksService, sessionId: string, target: Target | undefined): void {
  if (target === undefined) return;
  const line = target.lines[0];
  Links.Open({
    href: line === undefined ? target.path : `${target.path}:${line}`,
    sessionId,
    exact: true,
  });
}

export function renderToolCall(ctx: TimelineRenderContext, item: TimelineToolCallItemDto, agentId?: string): UiNode {
  const { I18n, Links, view, target, state, taskScope } = ctx;
  const toolView = buildToolCallView(item, target.directory);

  const rawTitle = item.title?.trim();
  const fallbackTitle = rawTitle !== undefined && rawTitle.length > 0 ? rawTitle : kindLabel(I18n, toolView.kind);
  // Built-in presentation override for the `agy` ACP agent's read calls.
  const isAgyRead = agentId === "agy" && toolView.kind === "read";
  const title = isAgyRead ? kindLabel(I18n, toolView.kind) : fallbackTitle;
  const subtitle = isAgyRead
    ? agyLocationSummary(I18n, toolView.targets)
    : targetSummary(I18n, toolView.targets, title);
  const args = targetArgs(toolView.targets);

  const status = item.status;
  const failed = status === "failed";
  const active = status === "pending" || status === "in_progress";
  const canExpand = toolView.blocks.length > 0;

  const expandKey = makeToolExpandKey(taskScope, item.seq);
  const expanded = canExpand && state.isExpanded(expandKey, failed);

  const headerIcon =
    toolView.kind === "read" && toolView.targets.length === 1
      ? fileIcon(toolView.targets[0]?.name)
      : TOOL_KIND_ICONS[toolView.kind];

  const triggerChildren: UiNode[] = [
    active
      ? ui.loader({ size: 13 })
      : ui.icon(headerIcon, {
          size: 13,
          color: failed ? "status-danger" : "icon-weak",
        }),
    ui.text(title, TITLE_TEXT, { dir: "auto", help: title }),
  ];

  if (subtitle !== undefined) {
    triggerChildren.push(ui.text(subtitle, SUBTITLE_TEXT, { dir: "auto", help: subtitle, shrink: true }));
  }
  if (args !== undefined) {
    triggerChildren.push(ui.text(args, ARGS_TEXT));
  }
  if (failed) {
    triggerChildren.push(
      ui.text(I18n.T("timeline.tool.failed"), { size: 11, weight: "medium", color: "status-danger", noWrap: true }),
    );
  }
  if (canExpand) {
    triggerChildren.push(ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }));
  }

  const triggerLabel = subtitle !== undefined ? `${title} ${subtitle}` : title;
  const headerRowChildren: UiNode[] = [
    ui.row(
      {
        key: `acp-tool-trigger-${item.seq}`,
        role: canExpand ? "button" : undefined,
        label: canExpand ? triggerLabel : undefined,
        grow: 1,
        shrink: true,
        minW: 0,
        gap: 6,
        align: "center",
        py: 4,
        px: 6,
        radius: 5,
        hover: canExpand ? "surface-hover" : undefined,
        cursor: canExpand ? "pointer" : "default",
        onPress: canExpand
          ? view.Handler(() => {
              state.toggleExpanded(expandKey, failed);
            })
          : undefined,
      },
      triggerChildren,
    ),
  ];

  if (toolView.targets.length > 0) {
    const primaryTarget = toolView.targets[0];
    headerRowChildren.push(
      ui.iconButton({
        key: `acp-tool-open-${item.seq}`,
        icon: "arrow-up-right",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("timeline.tool.openFile"),
        help: I18n.T("timeline.tool.openFile"),
        onPress: view.Handler(() => {
          openTarget(Links, target.sessionId, primaryTarget);
        }),
      }),
    );
  }

  const children: UiNode[] = [
    ui.row({ key: `acp-tool-head-${item.seq}`, w: "full", align: "center", gap: 4 }, headerRowChildren),
  ];

  if (expanded) {
    const bodyBlocks: UiNode[] = toolView.blocks.map((block, index) => {
      const bKey = toolCallBlockKey(item.seq, index);
      switch (block.type) {
        case "error":
          return ui.frame(ERROR_CARD_STYLE, { key: bKey, role: "alert" }, [
            ui.text(I18n.T("timeline.tool.error"), { size: 12, weight: "semibold", color: "status-danger" }),
            ui.text(block.message, {
              size: 12,
              mono: true,
              color: "text-base",
              wrap: true,
              selectable: true,
              dir: "auto",
            }),
          ]);

        case "diff": {
          const diffExpandKey = makeDiffExpandKey(taskScope, item.seq, index);
          const diffExpanded = state.isExpanded(diffExpandKey, false);
          const diffCacheKey = makeDiffCacheKey(taskScope, item.seq, index, block.target.path);
          const { doc, totals } = state.diffs.getDiff(
            taskScope,
            diffCacheKey,
            item,
            {
              path: block.target.display,
              before: block.oldText,
              after: block.newText,
              status: inferDiffStatus(block.oldText, block.newText),
            },
            diffExpanded,
          );
          const added = totals?.added ?? 0;
          const removed = totals?.removed ?? 0;

          const fileRowChildren: UiNode[] = [
            ui.row(
              {
                key: `${bKey}-toggle`,
                role: "button",
                label: block.target.display || block.target.name || block.target.path,
                grow: 1,
                shrink: true,
                minW: 0,
                gap: 6,
                align: "center",
                px: 8,
                py: 6,
                radius: 5,
                hover: "surface-hover",
                cursor: "pointer",
                help: block.target.path,
                onPress: view.Handler(() => {
                  if (diffExpanded) {
                    state.diffs.releaseDiff(diffCacheKey);
                  }
                  state.toggleExpanded(diffExpandKey, false);
                }),
              },
              [
                ui.icon(fileIcon(block.target.name), { size: 13, color: "icon-weak" }),
                block.target.directory
                  ? ui.text(block.target.directory, {
                      size: 12,
                      color: "text-muted",
                      truncate: true,
                      shrink: true,
                      dir: "ltr",
                    })
                  : null,
                ui.text(block.target.name, { size: 12, weight: "medium", color: "text-base", truncate: true }),
                block.target.lines.length > 0 ? ui.text(linesLabel(block.target.lines), ARGS_TEXT) : null,
                added > 0
                  ? ui.text(`+${added}`, { size: 11, mono: true, color: "status-success", noWrap: true })
                  : null,
                removed > 0
                  ? ui.text(`-${removed}`, { size: 11, mono: true, color: "status-danger", noWrap: true })
                  : null,
                ui.icon(diffExpanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
              ],
            ),
            ui.iconButton({
              key: `${bKey}-open`,
              icon: "arrow-up-right",
              size: "small",
              variant: "ghost-muted",
              label: I18n.T("timeline.tool.openFile"),
              help: I18n.T("timeline.tool.openFile"),
              onPress: view.Handler(() => {
                openTarget(Links, target.sessionId, block.target);
              }),
            }),
          ];

          const diffCardChildren: UiNode[] = [
            ui.row({ key: `${bKey}-head`, w: "full", align: "center", gap: 4 }, fileRowChildren),
          ];

          if (diffExpanded) {
            diffCardChildren.push(ui.divider());
            if (doc !== null) {
              diffCardChildren.push(
                ui.diffView({
                  key: `${bKey}-diffview`,
                  diff: doc,
                  mode: "unified",
                  file: block.target.display,
                  w: "full",
                  h: Math.min(360, (added + removed + 6) * 20 + 44),
                }),
              );
            } else {
              diffCardChildren.push(
                ui.row(
                  { key: `${bKey}-diff-fallback`, w: "full", align: "center", justify: "between", gap: 8, pad: 10 },
                  [
                    ui.text(I18n.T("timeline.tool.diffUnavailable"), {
                      size: 12,
                      color: "text-muted",
                      wrap: true,
                      grow: 1,
                      minW: 0,
                    }),
                    ui.button({
                      key: `${bKey}-diff-fallback-open`,
                      text: I18n.T("timeline.tool.openFile"),
                      icon: "arrow-up-right",
                      size: "small",
                      variant: "neutral",
                      onPress: view.Handler(() => {
                        openTarget(Links, target.sessionId, block.target);
                      }),
                    }),
                  ],
                ),
              );
            }
          }

          return ui.frame(
            {
              key: bKey,
              w: "full",
              radius: 6,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
              clip: true,
            },
            diffCardChildren,
          );
        }

        case "content":
          return renderContentBlock(ctx, bKey, block.block, true);

        case "terminal":
          return ui.row(CONTENT_CHIP_STYLE, { key: bKey, help: block.terminalId }, [
            ui.icon("terminal", { size: 13, color: "icon-weak" }),
            ui.text(I18n.T("timeline.tool.terminal"), { size: 12, color: "text-base" }),
            ui.text(block.terminalId, { size: 11, mono: true, color: "text-muted", truncate: true }),
          ]);

        case "session":
          return ui.row(CONTENT_CHIP_STYLE, { key: bKey, help: block.sessionId }, [
            ui.icon("sessions-stack", { size: 13, color: "icon-weak" }),
            ui.text(I18n.T("timeline.tool.session"), { size: 12, color: "text-base" }),
            ui.text(block.sessionId, { size: 11, mono: true, color: "text-muted", truncate: true }),
          ]);

        case "files":
          return ui.col({ key: bKey, w: "full", gap: 4 }, [
            ...block.targets.map((fileTarget, fIdx) =>
              ui.row(
                {
                  key: `${bKey}-file-${fIdx}`,
                  role: "button",
                  label: fileTarget.display || fileTarget.name || fileTarget.path,
                  w: "full",
                  gap: 6,
                  align: "center",
                  px: 8,
                  py: 5,
                  radius: 5,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
                  hover: "surface-hover",
                  cursor: "pointer",
                  help: fileTarget.path,
                  onPress: view.Handler(() => {
                    openTarget(Links, target.sessionId, fileTarget);
                  }),
                },
                [
                  ui.icon(targetIcon(toolView.kind, fileTarget), { size: 13, color: "icon-weak" }),
                  fileTarget.directory
                    ? ui.text(fileTarget.directory, {
                        size: 12,
                        color: "text-muted",
                        truncate: true,
                        shrink: true,
                        dir: "ltr",
                      })
                    : null,
                  ui.text(fileTarget.name, { size: 12, weight: "medium", color: "text-base", truncate: true, grow: 1 }),
                  fileTarget.lines.length > 0 ? ui.text(linesLabel(fileTarget.lines), ARGS_TEXT) : null,
                  ui.icon("arrow-up-right", { size: 12, color: "icon-weak" }),
                ],
              ),
            ),
          ]);
      }
    });

    children.push(
      ui.row({ key: `acp-tool-body-${item.seq}`, w: "full", pl: 12, pt: 4, pb: 4, gap: 8 }, [
        ui.box({ w: 2, fill: "border-weak", radius: 1, shrink: false }),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 6 }, bodyBlocks),
      ]),
    );
  } else {
    state.diffs.releaseForItem(taskScope, item.seq);
  }

  return ui.col({ key: `acp-tl-tool-${item.seq}`, w: "full" }, children);
}
