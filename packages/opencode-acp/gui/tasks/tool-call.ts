import ui from "@opencode/ui";

import type { ContentBlockDto, TimelineToolCallItemDto } from "../../src/rpc";
import { CONTENT_CHIP_STYLE, fileIcon, renderContentBlock } from "./content-block";
import type { TimelineRenderContext } from "./format";

type ToolKind =
  "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

interface Target {
  readonly path: string;
  readonly display: string;
  readonly directory: string;
  readonly name: string;
  readonly lines: readonly number[];
}

type ToolCallBlock =
  | {
      readonly type: "diff";
      readonly source: object;
      readonly target: Target;
      readonly oldText: string;
      readonly newText: string;
    }
  | { readonly type: "content"; readonly block: ContentBlockDto }
  | { readonly type: "shell"; readonly command: string; readonly output: string }
  | { readonly type: "terminal"; readonly terminalId: string }
  | { readonly type: "session"; readonly sessionId: string }
  | { readonly type: "files"; readonly targets: readonly Target[] };

type ShellCommandView = {
  readonly command: string;
  readonly output: string;
  readonly summary: string | undefined;
};

const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "run_shell_command",
  "execute_command",
  "execute_shell_command",
  "shell",
  "bash",
  "sh",
  "zsh",
  "pwsh",
  "powershell",
  "terminal",
]);

const SHELL_COMMAND_KEYS = ["CommandLine", "commandLine", "command_line", "command", "cmd"] as const;
const SHELL_SUMMARY_KEYS = ["toolSummary", "tool_summary", "summary", "description"] as const;

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function pickStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")) {
      const joined = (value as readonly string[]).join(" ").trim();
      if (joined.length > 0) return joined;
    }
  }
  return undefined;
}

/** Normalizes line endings and trims leading blank lines and trailing whitespace while preserving first-line indentation (e.g. `sed` output). */
function normalizeShellText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "");
}

function isShellToolCall(item: TimelineToolCallItemDto): boolean {
  if (item.kind?.trim().toLowerCase() === "execute") return true;
  const name = item.name?.trim().toLowerCase();
  return name !== undefined && SHELL_TOOL_NAMES.has(name);
}

function extractShellCommand(item: TimelineToolCallItemDto): string | undefined {
  if (typeof item.rawInput === "string") {
    const trimmed = item.rawInput.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const record = readRecord(item.rawInput);
  return record !== undefined ? pickStringField(record, SHELL_COMMAND_KEYS) : undefined;
}

function rawOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  const record = readRecord(value);
  if (record === undefined) return "";
  const parts: string[] = [];
  const output = record.output ?? record.stdout;
  if (typeof output === "string" && output.length > 0) parts.push(output);
  if (typeof record.stderr === "string" && record.stderr.length > 0) parts.push(record.stderr);
  return parts.join("\n");
}

function extractShellContentText(item: TimelineToolCallItemDto): string {
  return item.content
    .flatMap((entry) => (entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : []))
    .join("\n");
}

function extractShellCommandView(item: TimelineToolCallItemDto): ShellCommandView | undefined {
  if (!isShellToolCall(item)) return undefined;
  const command = extractShellCommand(item);
  if (command === undefined) return undefined;

  const contentText = normalizeShellText(extractShellContentText(item));
  const output = contentText.length > 0 ? contentText : normalizeShellText(rawOutputText(item.rawOutput));
  const record = readRecord(item.rawInput);

  return {
    command,
    output,
    summary: record !== undefined ? pickStringField(record, SHELL_SUMMARY_KEYS) : undefined,
  };
}

function collapseShellLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const TOOL_META: Record<ToolKind, { readonly icon: IconName; readonly labelKey: string }> = {
  read: { icon: "file-document", labelKey: "timeline.tool.kind.read" },
  edit: { icon: "code-lines", labelKey: "timeline.tool.kind.edit" },
  delete: { icon: "trash", labelKey: "timeline.tool.kind.delete" },
  move: { icon: "arrow-right", labelKey: "timeline.tool.kind.move" },
  search: { icon: "magnifying-glass-menu", labelKey: "timeline.tool.kind.search" },
  execute: { icon: "terminal", labelKey: "timeline.tool.kind.execute" },
  think: { icon: "outline-brain", labelKey: "timeline.tool.kind.think" },
  fetch: { icon: "select-element", labelKey: "timeline.tool.kind.fetch" },
  switch_mode: { icon: "selector", labelKey: "timeline.tool.kind.switchMode" },
  other: { icon: "code", labelKey: "timeline.tool.default" },
};

const ARGS_TEXT = Object.freeze({ size: 11, mono: true, color: "text-muted" as const, noWrap: true });

function normalizeKind(value: string | null): ToolKind {
  return value !== null && Object.prototype.hasOwnProperty.call(TOOL_META, value) ? (value as ToolKind) : "other";
}

function pathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function displayPath(path: string, root: string): string {
  const normalizedPath = path.replace(/\\/g, "/");
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedRoot.length === 0) return normalizedPath;
  if (normalizedPath === normalizedRoot) return "/";
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) return normalizedPath.slice(normalizedRoot.length + 1);
  return normalizedPath;
}

function extractErrorMessage(item: TimelineToolCallItemDto): string | undefined {
  if (item.status !== "failed") return undefined;
  const trim = (value: string) => value.replace(/^Error:\s*/, "").trim();
  if (typeof item.rawOutput === "string") {
    const message = trim(item.rawOutput);
    if (message.length > 0) return message;
  }
  if (typeof item.rawOutput !== "object" || item.rawOutput === null || Array.isArray(item.rawOutput)) {
    return undefined;
  }
  const record = item.rawOutput as Record<string, unknown>;
  for (const key of ["error", "message", "stderr"]) {
    const value = record[key];
    if (typeof value === "string") {
      const message = trim(value);
      if (message.length > 0) return message;
    }
  }
  return undefined;
}

function collectTargets(
  item: TimelineToolCallItemDto,
  root: string,
): { targets: Target[]; byKey: Map<string, Target> } {
  const order: Array<{ key: string; path: string; lines: number[] }> = [];
  const rawByKey = new Map<string, { key: string; path: string; lines: number[] }>();

  const ensure = (path: string) => {
    const key = pathKey(path);
    let existing = rawByKey.get(key);
    if (existing === undefined) {
      existing = { key, path, lines: [] };
      rawByKey.set(key, existing);
      order.push(existing);
    }
    return existing;
  };

  for (const entry of item.content) {
    if (entry.type === "diff" && entry.path.length > 0) ensure(entry.path);
  }
  for (const loc of item.locations) {
    if (loc.path.length === 0) continue;
    const target = ensure(loc.path);
    if (loc.line != null && !target.lines.includes(loc.line)) target.lines.push(loc.line);
  }

  const byKey = new Map<string, Target>();
  const targets = order.map((entry) => {
    const display = displayPath(entry.path, root);
    const slash = display.lastIndexOf("/");
    entry.lines.sort((a, b) => a - b);
    const target: Target = {
      path: entry.path,
      display,
      directory: slash < 0 ? "" : display.slice(0, slash + 1),
      name: slash < 0 ? display : display.slice(slash + 1),
      lines: entry.lines,
    };
    byKey.set(entry.key, target);
    return target;
  });
  return { targets, byKey };
}

function collectBlocks(
  item: TimelineToolCallItemDto,
  targets: readonly Target[],
  byKey: Map<string, Target>,
  shellView: ShellCommandView | undefined,
): ToolCallBlock[] {
  const blocks: ToolCallBlock[] = [];
  const terminals = new Set<string>();
  const sessions = new Set<string>();
  if (shellView !== undefined) blocks.push({ type: "shell", command: shellView.command, output: shellView.output });

  for (const entry of item.content) {
    switch (entry.type) {
      case "diff": {
        const oldText = (entry.oldText ?? "").replace(/\r\n?/g, "\n");
        const newText = entry.newText.replace(/\r\n?/g, "\n");
        if (oldText === newText) continue;
        const target = byKey.get(pathKey(entry.path));
        if (target !== undefined) blocks.push({ type: "diff", source: entry, target, oldText, newText });
        break;
      }
      case "content":
        // Shell tool text output is already rendered inside the shell card; skip raw text blocks.
        if (shellView !== undefined && entry.content.type === "text") continue;
        if (entry.content.type === "text" && entry.content.text.trim().length === 0) continue;
        blocks.push({ type: "content", block: entry.content });
        break;
      case "terminal":
        if (!terminals.has(entry.terminalId)) {
          terminals.add(entry.terminalId);
          blocks.push({ type: "terminal", terminalId: entry.terminalId });
        }
        break;
      case "session":
        if (!sessions.has(entry.sessionId)) {
          sessions.add(entry.sessionId);
          blocks.push({ type: "session", sessionId: entry.sessionId });
        }
        break;
    }
  }

  if (blocks.length === 0 && targets.length > 1) blocks.push({ type: "files", targets });
  const message = extractErrorMessage(item);
  if (message !== undefined) {
    const normalizedMessage = normalizeShellText(message);
    const alreadyShown = [extractShellContentText(item), rawOutputText(item.rawOutput), shellView?.output ?? ""].some(
      (text) => normalizeShellText(text).includes(normalizedMessage),
    );
    if (!alreadyShown) blocks.unshift({ type: "content", block: { type: "text", text: message } });
  }
  return blocks;
}

function formatLines(lines: readonly number[], max: number): string {
  const head = lines
    .slice(0, max)
    .map((line) => `:${line}`)
    .join(" ");
  return lines.length > max ? `${head} +${lines.length - max}` : head;
}

function targetSummary(
  I18n: I18nService,
  targets: readonly Target[],
  title: string,
  useDisplayPath: boolean,
): string | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length > 1) {
    const label = I18n.T("timeline.tool.fileCount", { count: targets.length });
    return !useDisplayPath && title.includes(label) ? undefined : label;
  }
  const target = targets[0];
  if (target === undefined) return undefined;
  if (useDisplayPath) return target.display || target.name || undefined;
  if (title.includes(target.path) || (target.name.length > 0 && title.includes(target.name))) {
    return target.directory.length > 0 ? target.directory : undefined;
  }
  return target.name.length > 0 ? target.name : target.display || undefined;
}

function openTarget(Links: LinksService, sessionId: string, target: Target | undefined): void {
  if (target === undefined) return;
  const line = target.lines[0];
  Links.Open({ href: line === undefined ? target.path : `${target.path}:${line}`, sessionId, exact: true });
}

function renderFilePath(fileTarget: Target, growName: boolean): (UiNode | null)[] {
  return [
    fileTarget.directory
      ? ui.text(fileTarget.directory, { size: 12, color: "text-muted", truncate: true, shrink: true, dir: "ltr" })
      : null,
    ui.text(fileTarget.name, {
      size: 12,
      weight: "medium",
      color: "text-base",
      truncate: true,
      grow: growName ? 1 : undefined,
    }),
  ];
}

function renderChip(key: string, icon: BuiltinIconName, label: string, value: string): UiNode {
  return ui.row(CONTENT_CHIP_STYLE, { key, help: value }, [
    ui.icon(icon, { size: 13, color: "icon-weak" }),
    ui.text(label, { size: 12, color: "text-base" }),
    ui.text(value, { size: 11, mono: true, color: "text-muted", truncate: true }),
  ]);
}

function renderShellSection(
  ctx: TimelineRenderContext,
  itemSeq: number,
  blockKey: string,
  section: "command" | "output",
  text: string,
): UiNode {
  const { I18n, view, state, target } = ctx;
  const taskId = state.selectedTaskId(target.key) ?? "";
  const copyKey = `${target.key}\n${taskId}\ntool:${itemSeq}\nshell:${section}`;
  const copied = ctx.isCopied(copyKey);
  const copyLabel = I18n.T(section === "command" ? "timeline.shell.copyCommand" : "timeline.shell.copyOutput");
  const label = copied ? I18n.T("timeline.shell.copied") : copyLabel;

  const fill = section === "command" ? ("bg-base" as const) : ("surface-1" as const);

  return ui.box(
    {
      key: `${blockKey}-${section}`,
      w: "full",
      px: 12,
      py: 10,
      pr: 34,
      fill,
    },
    [
      ui.text(text, {
        key: `${blockKey}-${section}-text`,
        w: "full",
        size: 13,
        lineHeight: 20,
        mono: true,
        color: section === "command" ? "text-base" : "text-muted",
        wrap: true,
        selectable: true,
        dir: "ltr",
      }),
      ui.box(
        {
          key: `${blockKey}-${section}-copy-wrap`,
          pin: { top: 4, right: 4 },
          revealOnHover: !copied,
          shrink: false,
        },
        [
          ui.iconButton({
            key: `${blockKey}-${section}-copy`,
            icon: copied ? "check" : "outline-copy",
            size: "small",
            variant: "ghost-muted",
            color: "icon-weak",
            label,
            help: label,
            helpOpen: copied,
            onPress: view.Handler(() => {
              ctx.copyText(itemSeq, copyKey, text);
            }),
          }),
        ],
      ),
    ],
  );
}

function renderShellCard(
  ctx: TimelineRenderContext,
  seq: number,
  key: string,
  shell: Pick<ShellCommandView, "command" | "output">,
): UiNode {
  const { I18n } = ctx;
  const children: UiNode[] = [];
  if (shell.command.length > 0) {
    children.push(renderShellSection(ctx, seq, key, "command", shell.command));
  }
  if (shell.output.length > 0) {
    if (children.length > 0) children.push(ui.divider({ key: `${key}-divider`, color: "border-base" }));
    children.push(renderShellSection(ctx, seq, key, "output", shell.output));
  }

  return ui.frame(
    {
      key,
      w: "full",
      radius: 6,
      border: "border-base",
      borderWidth: 0.5,
      fill: "bg-base",
      clip: true,
      scrollY: true,
      maxH: 240,
      hoverGroup: true,
      role: "region",
      label: I18n.T("timeline.shell.scrollLabel"),
    },
    children,
  );
}

export function renderToolCall(ctx: TimelineRenderContext, item: TimelineToolCallItemDto): UiNode {
  const { I18n, Links, view, target, state } = ctx;
  const kind = normalizeKind(item.kind);
  const shellView = extractShellCommandView(item);
  const { targets, byKey } = collectTargets(item, target.directory);
  const blocks = collectBlocks(item, targets, byKey, shellView);

  const rawTitle = item.title?.trim();
  const kindTitle = I18n.T(TOOL_META[kind].labelKey);
  const hasRawTitle = rawTitle !== undefined && rawTitle.length > 0;
  const baseTitle = hasRawTitle ? rawTitle : (shellView?.command ?? kindTitle);
  const title = shellView !== undefined ? collapseShellLine(baseTitle) : baseTitle;
  const shellSummary = shellView?.summary !== undefined ? collapseShellLine(shellView.summary) : undefined;
  const useDisplayPath = !hasRawTitle && shellView === undefined;
  const subtitle = shellSummary ?? targetSummary(I18n, targets, title, useDisplayPath);
  const primaryTarget = targets[0];
  const args =
    targets.length === 1 && primaryTarget && primaryTarget.lines.length > 0
      ? formatLines(primaryTarget.lines, 2)
      : undefined;

  const failed = item.status === "failed";
  const active = item.status === "pending" || item.status === "in_progress";
  const canExpand = blocks.length > 0;
  const expandKey = `tool:${item.seq}`;
  const expanded = canExpand && state.isExpanded(expandKey, failed);

  const headerIcon = kind === "read" && targets.length === 1 ? fileIcon(primaryTarget?.name) : TOOL_META[kind].icon;
  const collapsedShellSummary = shellView !== undefined && !expanded && shellSummary !== undefined;
  const triggerChildren: UiNode[] = [
    active ? ui.loader({ size: 13 }) : ui.icon(headerIcon, { size: 13, color: failed ? "status-danger" : "icon-weak" }),
  ];
  if (collapsedShellSummary) {
    triggerChildren.push(
      ui.text(shellSummary, {
        size: 13,
        color: "text-base",
        truncate: true,
        noWrap: true,
        shrink: true,
        minW: 0,
        dir: "auto",
        help: shellSummary,
      }),
    );
  } else {
    triggerChildren.push(
      shellView !== undefined
        ? ui.text(title, {
            size: 13,
            color: "text-muted",
            truncate: true,
            noWrap: true,
            shrink: true,
            minW: 0,
            dir: "auto",
            help: title,
          })
        : ui.text(title, {
            size: 12,
            weight: "medium",
            color: "text-base",
            truncate: true,
            dir: "auto",
            help: title,
          }),
    );
    if (subtitle !== undefined) {
      triggerChildren.push(
        ui.text(
          subtitle,
          shellView !== undefined && shellSummary === undefined
            ? {
                size: 13,
                mono: true,
                color: "text-base",
                truncate: true,
                noWrap: true,
                shrink: true,
                minW: 0,
                dir: "auto",
                help: subtitle,
              }
            : { size: 12, color: "text-muted", truncate: true, dir: "auto", help: subtitle, shrink: true },
        ),
      );
    }
  }
  if (args !== undefined) triggerChildren.push(ui.text(args, ARGS_TEXT));
  if (failed) {
    triggerChildren.push(
      ui.text(I18n.T("timeline.tool.failed"), { size: 11, weight: "medium", color: "status-danger", noWrap: true }),
    );
  }
  if (canExpand)
    triggerChildren.push(ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }));

  const headerLabel = collapsedShellSummary ? shellSummary : subtitle !== undefined ? `${title} ${subtitle}` : title;
  const headerRowChildren: UiNode[] = [
    ui.row(
      {
        key: `acp-tool-trigger-${item.seq}`,
        role: canExpand ? "button" : undefined,
        label: canExpand ? headerLabel : undefined,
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
              if (expanded) state.resources.releaseDiffsForSeq(item.seq);
              state.toggleExpanded(item.seq, expandKey, failed);
            })
          : undefined,
      },
      triggerChildren,
    ),
  ];

  if (primaryTarget !== undefined) {
    headerRowChildren.push(
      ui.row({ key: `acp-tool-open-wrap-${item.seq}`, revealOnHover: true, shrink: false }, [
        ui.iconButton({
          key: `acp-tool-open-${item.seq}`,
          icon: "arrow-up-right",
          size: "small",
          variant: "ghost-muted",
          label: I18n.T("timeline.tool.openFile"),
          help: I18n.T("timeline.tool.openFile"),
          onPress: view.Handler(() => openTarget(Links, target.sessionId, primaryTarget)),
        }),
      ]),
    );
  }

  const children: UiNode[] = [
    ui.row(
      { key: `acp-tool-head-${item.seq}`, w: "full", align: "center", gap: 4, hoverGroup: true },
      headerRowChildren,
    ),
  ];

  if (expanded) {
    const bodyBlocks: UiNode[] = blocks.map((block, index) => {
      const bKey = `acp-tool-${item.seq}-blk-${index}`;
      switch (block.type) {
        case "shell":
          return renderShellCard(ctx, item.seq, bKey, block);

        case "diff": {
          const diffExpandKey = `diff:${item.seq}:${index}`;
          const diffExpanded = state.isExpanded(diffExpandKey, false);
          const diffKey = `diff:${item.seq}:${index}:${block.target.path}`;
          const status: CustomDiffFileStatus =
            block.oldText.length === 0 ? "added" : block.newText.length === 0 ? "deleted" : "modified";
          const { doc, totals } = state.resources.getDiff(
            item.seq,
            diffKey,
            block.source,
            { path: block.target.display, before: block.oldText, after: block.newText, status },
            diffExpanded,
          );
          const added = totals?.added ?? 0;
          const removed = totals?.removed ?? 0;

          const diffCardChildren: UiNode[] = [
            ui.row({ key: `${bKey}-head`, w: "full", align: "center", gap: 4, hoverGroup: true }, [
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
                    if (diffExpanded) state.resources.releaseDiff(diffKey);
                    state.toggleExpanded(item.seq, diffExpandKey, false);
                  }),
                },
                [
                  ui.icon(fileIcon(block.target.name), { size: 13, color: "icon-weak" }),
                  ...renderFilePath(block.target, false),
                  block.target.lines.length > 0 ? ui.text(formatLines(block.target.lines, 3), ARGS_TEXT) : null,
                  added > 0
                    ? ui.text(`+${added}`, { size: 11, mono: true, color: "status-success", noWrap: true })
                    : null,
                  removed > 0
                    ? ui.text(`-${removed}`, { size: 11, mono: true, color: "status-danger", noWrap: true })
                    : null,
                  ui.icon(diffExpanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
                ],
              ),
              ui.row({ key: `${bKey}-open-wrap`, revealOnHover: true, shrink: false }, [
                ui.iconButton({
                  key: `${bKey}-open`,
                  icon: "arrow-up-right",
                  size: "small",
                  variant: "ghost-muted",
                  label: I18n.T("timeline.tool.openFile"),
                  help: I18n.T("timeline.tool.openFile"),
                  onPress: view.Handler(() => openTarget(Links, target.sessionId, block.target)),
                }),
              ]),
            ]),
          ];

          if (diffExpanded) {
            diffCardChildren.push(ui.divider());
            diffCardChildren.push(
              doc !== null
                ? ui.diffView({
                    key: `${bKey}-diffview`,
                    diff: doc,
                    mode: "unified",
                    file: block.target.display,
                    w: "full",
                    h: Math.min(360, (added + removed + 6) * 20 + 44),
                  })
                : ui.row(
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
                        onPress: view.Handler(() => openTarget(Links, target.sessionId, block.target)),
                      }),
                    ],
                  ),
            );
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
          return renderContentBlock(ctx, item.seq, bKey, block.block, true);

        case "terminal":
          return renderChip(bKey, "terminal", I18n.T("timeline.tool.terminal"), block.terminalId);

        case "session":
          return renderChip(bKey, "speech-bubble", I18n.T("timeline.tool.session"), block.sessionId);

        case "files":
          return ui.col(
            { key: bKey, w: "full", gap: 4 },
            block.targets.map((fileTarget, fIdx) =>
              ui.row(
                {
                  key: `${bKey}-file-${fIdx}`,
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
                  role: "button",
                  label: fileTarget.display || fileTarget.name || fileTarget.path,
                  help: fileTarget.path,
                  onPress: view.Handler(() => openTarget(Links, target.sessionId, fileTarget)),
                },
                [
                  ui.icon(kind === "search" || kind === "execute" ? "folder" : fileIcon(fileTarget.name), {
                    size: 13,
                    color: "icon-weak",
                  }),
                  ...renderFilePath(fileTarget, true),
                  fileTarget.lines.length > 0 ? ui.text(formatLines(fileTarget.lines, 3), ARGS_TEXT) : null,
                  ui.icon("arrow-up-right", { size: 12, color: "icon-weak" }),
                ],
              ),
            ),
          );
      }
    });

    children.push(
      ui.row({ key: `acp-tool-body-${item.seq}`, w: "full", pl: 12, pt: 4, pb: 4, gap: 8 }, [
        ui.box({ w: 2, fill: "border-weak", radius: 1, shrink: false }),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 6 }, bodyBlocks),
      ]),
    );
  } else {
    // Idempotent cleanup when a failed tool transitions to completed and auto-collapses.
    state.resources.releaseDiffsForSeq(item.seq);
  }

  return ui.col({ key: `acp-tl-tool-${item.seq}`, w: "full" }, children);
}
