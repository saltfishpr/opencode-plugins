import { usePlugin, type IconName, type MountedSession } from "@opencode/plugin/gui";
import { createMemo, createSignal, For, Index, Match, onCleanup, Show, Switch } from "solid-js";

import type {
  ContentBlockDto,
  DiffDto,
  PlanEntryDto,
  TimelineAgentMessageItemDto,
  TimelineAgentThoughtItemDto,
  TimelineCompactionItemDto,
  TimelineItemDto,
  TimelinePlanItemDto,
  TimelineSessionMessageItemDto,
  TimelineToolCallItemDto,
  TimelineUserMessageItemDto,
} from "../../rpc.js";
import type { definition, GuiContext } from "../definition.js";
import { DeferredMarkdown } from "./deferred-markdown.js";

type ContentSegment =
  { kind: "text"; text: string } | { kind: "block"; block: Exclude<ContentBlockDto, { type: "text" }> };

function groupContentBlocks(blocks: readonly ContentBlockDto[], fallbackText: string): ContentSegment[] {
  if (blocks.length === 0) {
    return fallbackText.length > 0 ? [{ kind: "text", text: fallbackText }] : [];
  }

  const segments: ContentSegment[] = [];
  let pendingText = "";

  const flushText = () => {
    if (pendingText.length > 0) {
      segments.push({ kind: "text", text: pendingText });
      pendingText = "";
    }
  };

  for (const block of blocks) {
    if (block.type === "text") {
      pendingText += block.text;
    } else {
      flushText();
      segments.push({ kind: "block", block });
    }
  }
  flushText();
  return segments;
}

function summarizeInlineText(text: string, maxLen = 96): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= maxLen) return line;
  return `${line.slice(0, maxLen - 1)}…`;
}

function formatUnknownPayload(value: unknown): { content: string; language?: string } {
  if (typeof value === "string") {
    return { content: value };
  }
  try {
    return { content: JSON.stringify(value, null, 2), language: "json" };
  } catch {
    return { content: String(value) };
  }
}

function formatUnifiedDiff(diff: DiffDto): string {
  const lines: string[] = [];
  if (diff.oldText != null && diff.oldText.length > 0) {
    for (const line of diff.oldText.split("\n")) {
      lines.push(`- ${line}`);
    }
  }
  if (diff.newText.length > 0) {
    for (const line of diff.newText.split("\n")) {
      lines.push(`+ ${line}`);
    }
  }
  return lines.join("\n");
}

function isToolFailed(status: string | null): boolean {
  return status === "failed" || status === "error";
}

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

interface ShellCommandView {
  readonly command: string;
  readonly output: string;
  readonly summary: string | undefined;
}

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

/** 统一换行并去掉首尾空行，但保留首行缩进，避免破坏类似 `sed` 输出的排版。 */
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

/** 仅在确认是命令执行类工具且能解析出命令行时返回摘要，避免无谓地拼接大段输出。 */
function extractShellSummary(item: TimelineToolCallItemDto): string | undefined {
  if (!isShellToolCall(item) || extractShellCommand(item) === undefined) return undefined;
  const record = readRecord(item.rawInput);
  return record !== undefined ? pickStringField(record, SHELL_SUMMARY_KEYS) : undefined;
}

/** 命令执行类工具的 shell 视图；无法从输入中解析出命令行时返回 undefined，回退到通用渲染。 */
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

function isToolActive(status: string | null): boolean {
  return status === "in_progress" || status === "pending";
}

function toolKindIcon(kind: string | null): IconName {
  switch (kind) {
    case "execute":
      return "terminal";
    case "read":
      return "file-document";
    case "edit":
      return "edit";
    case "delete":
      return "trash";
    case "search":
      return "magnifying-glass";
    case "fetch":
      return "globe";
    case "think":
      return "brain";
    default:
      return "code";
  }
}

function extractToolErrorText(item: TimelineToolCallItemDto): string | undefined {
  if (!isToolFailed(item.status)) return undefined;

  if (typeof item.rawOutput === "string" && item.rawOutput.trim().length > 0) {
    return item.rawOutput.trim();
  }
  if (typeof item.rawOutput === "object" && item.rawOutput !== null) {
    const record = item.rawOutput as Record<string, unknown>;
    for (const key of ["error", "message", "stderr"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  for (const entry of item.content) {
    if (entry.type === "content" && entry.content.type === "text" && entry.content.text.trim().length > 0) {
      return entry.content.text.trim();
    }
  }
  return undefined;
}

function formatToolVerbAndDetail(
  item: TimelineToolCallItemDto,
  ctx: GuiContext,
): { verb: string; detail: string | undefined } {
  const name = item.name?.trim();
  const title = item.title?.trim();
  const kind = item.kind?.trim();
  const summary = extractShellSummary(item);

  // 命令执行类工具优先在右侧展示 Agent 给出的 toolSummary，命令本体放到展开后的卡片里。
  if (summary !== undefined) {
    return { verb: name || title || kind || ctx.t("timeline.tool.default"), detail: summary };
  }
  if (name && title && name !== title) {
    return { verb: name, detail: title };
  }
  if (title) {
    const fallbackDetail = item.locations[0]?.path;
    return { verb: title, detail: fallbackDetail && fallbackDetail !== title ? fallbackDetail : undefined };
  }
  if (name) {
    return { verb: name, detail: item.locations[0]?.path };
  }
  return {
    verb: kind || ctx.t("timeline.tool.default"),
    detail: item.locations[0]?.path,
  };
}

function ContentBlockChip(props: { block: Exclude<ContentBlockDto, { type: "text" }> }) {
  const ctx = usePlugin<typeof definition>();

  const chipInfo = createMemo((): { icon: IconName; label: string; detail?: string } => {
    const block = props.block;
    switch (block.type) {
      case "image":
        return {
          icon: "photo",
          label: ctx.t("timeline.attachment.image"),
          detail: block.mimeType,
        };
      case "audio":
        return {
          icon: "outline-audio",
          label: ctx.t("timeline.attachment.audio"),
          detail: block.mimeType,
        };
      case "resource_link":
        return {
          icon: "link",
          label: block.title || block.name,
          detail: block.uri,
        };
      case "resource":
        return {
          icon: "file-document",
          label: ctx.t("timeline.attachment.resource"),
          detail: block.resource.uri,
        };
    }
  });

  return (
    <span class="acp-content-chip" title={chipInfo().detail ?? chipInfo().label}>
      <ctx.ui.Icon name={chipInfo().icon} size="small" />
      <span class="acp-content-chip-label" dir="auto">
        {chipInfo().label}
      </span>
      <Show when={chipInfo().detail}>
        {(detail: () => string) => (
          <span class="acp-content-chip-detail" dir="auto">
            {detail()}
          </span>
        )}
      </Show>
    </span>
  );
}

function UserMessageItem(props: { item: TimelineUserMessageItemDto }) {
  const nonTextBlocks = createMemo(() =>
    props.item.content.filter((block): block is Exclude<ContentBlockDto, { type: "text" }> => block.type !== "text"),
  );

  return (
    <div class="acp-tl-user" data-optimistic={props.item.optimistic ? "true" : undefined}>
      <Show when={nonTextBlocks().length > 0}>
        <div class="acp-tl-user-attachments">
          <For each={nonTextBlocks()}>{(block) => <ContentBlockChip block={block} />}</For>
        </div>
      </Show>
      <Show when={props.item.text.length > 0}>
        <div class="acp-tl-user-bubble" dir="auto">
          {props.item.text}
        </div>
      </Show>
    </div>
  );
}

function AgentMessageItem(props: { item: TimelineAgentMessageItemDto }) {
  const segments = createMemo(() => groupContentBlocks(props.item.content, props.item.text));

  return (
    <div class="acp-tl-agent">
      <Index each={segments()}>
        {(segment) => (
          <Show
            when={segment().kind === "text"}
            fallback={
              <div class="acp-tl-block-row">
                <ContentBlockChip block={(segment() as Extract<ContentSegment, { kind: "block" }>).block} />
              </div>
            }
          >
            <DeferredMarkdown text={(segment() as Extract<ContentSegment, { kind: "text" }>).text} />
          </Show>
        )}
      </Index>
    </div>
  );
}

function AgentThoughtItem(props: { item: TimelineAgentThoughtItemDto }) {
  const ctx = usePlugin<typeof definition>();
  const [expanded, setExpanded] = createSignal(false);
  const preview = createMemo(() => summarizeInlineText(props.item.text, 84));

  return (
    <div class="acp-tl-collapsible" data-kind="thought" data-expanded={expanded() ? "true" : undefined}>
      <button
        type="button"
        class="acp-tl-trigger"
        aria-expanded={expanded()}
        onClick={() => setExpanded((open) => !open)}
      >
        <span class="acp-tl-trigger-verb">{ctx.t("timeline.thought")}</span>
        <Show when={!expanded() && preview().length > 0}>
          <span class="acp-tl-trigger-preview" dir="auto">
            {preview()}
          </span>
        </Show>
        <ctx.ui.Icon name={expanded() ? "chevron-down" : "chevron-right"} size="small" class="acp-tl-trigger-chevron" />
      </button>
      <Show when={expanded()}>
        <div class="acp-tl-rail">
          <ctx.ui.Markdown text={props.item.text} class="acp-tl-thought-markdown" />
        </div>
      </Show>
    </div>
  );
}

function ToolCallItem(props: { item: TimelineToolCallItemDto; session: () => MountedSession }) {
  const ctx = usePlugin<typeof definition>();
  const [expanded, setExpanded] = createSignal(isToolFailed(props.item.status));

  const header = createMemo(() => formatToolVerbAndDetail(props.item, ctx));
  const failed = () => isToolFailed(props.item.status);
  const active = () => isToolActive(props.item.status);
  const errorText = createMemo(() => extractToolErrorText(props.item));
  const shellView = createMemo(() => extractShellCommandView(props.item));

  // 失败信息已包含在 shell 卡片输出里时不再重复展示错误卡片。
  const bodyErrorText = createMemo(() => {
    const message = errorText();
    if (message === undefined) return undefined;
    const view = shellView();
    if (view === undefined) return message;
    return view.output.includes(normalizeShellText(message)) ? undefined : message;
  });

  const showErrorCard = createMemo(() => failed() && (shellView() === undefined || bodyErrorText() !== undefined));

  const contentBlocks = createMemo(() =>
    props.item.content
      .filter(
        (entry): entry is Extract<(typeof props.item.content)[number], { type: "content" }> => entry.type === "content",
      )
      .map((entry) => entry.content),
  );

  const outputText = createMemo(() =>
    contentBlocks()
      .filter((block): block is Extract<ContentBlockDto, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim(),
  );

  const outputNonText = createMemo(() =>
    contentBlocks().filter((block): block is Exclude<ContentBlockDto, { type: "text" }> => block.type !== "text"),
  );

  const diffs = createMemo<readonly DiffDto[]>(() => {
    if (props.item.diffs.length > 0) return props.item.diffs;
    return props.item.content.flatMap((entry) =>
      entry.type === "diff"
        ? [{ path: entry.path, oldText: entry.oldText, newText: entry.newText, _meta: entry._meta }]
        : [],
    );
  });

  const formattedInput = createMemo(() =>
    props.item.rawInput !== undefined ? formatUnknownPayload(props.item.rawInput) : undefined,
  );

  const formattedRawOutput = createMemo(() => {
    if (props.item.rawOutput === undefined) return undefined;
    // Avoid duplicating plain text that was already rendered via `content`.
    if (
      outputText().length > 0 &&
      typeof props.item.rawOutput === "string" &&
      props.item.rawOutput.trim() === outputText()
    ) {
      return undefined;
    }
    return formatUnknownPayload(props.item.rawOutput);
  });

  const hasDetails = createMemo(
    () =>
      shellView() !== undefined ||
      props.item.locations.length > 0 ||
      formattedInput() !== undefined ||
      diffs().length > 0 ||
      outputText().length > 0 ||
      outputNonText().length > 0 ||
      formattedRawOutput() !== undefined ||
      props.item.terminals.length > 0 ||
      props.item.sessions.length > 0 ||
      failed(),
  );

  function openLocation(path: string, line?: number | null): void {
    const href = line != null ? `${path}:${line}` : path;
    ctx.links.open({ href, session: props.session() });
  }

  return (
    <div
      class="acp-tl-collapsible"
      data-kind="tool"
      data-status={props.item.status ?? undefined}
      data-failed={failed() ? "true" : undefined}
      data-expanded={expanded() ? "true" : undefined}
    >
      <button
        type="button"
        class="acp-tl-trigger"
        disabled={!hasDetails()}
        aria-expanded={hasDetails() ? expanded() : undefined}
        onClick={() => {
          if (hasDetails()) setExpanded((open) => !open);
        }}
      >
        <span class="acp-tl-tool-indicator">
          <Switch fallback={<ctx.ui.Icon name={toolKindIcon(props.item.kind)} size="small" class="acp-tl-tool-icon" />}>
            <Match when={active()}>
              <ctx.ui.Loader size="small" />
            </Match>
            <Match when={failed()}>
              <ctx.ui.Icon name="circle-exclamation" size="small" class="acp-tl-tool-icon-danger" />
            </Match>
          </Switch>
        </span>
        <span class="acp-tl-trigger-verb" dir="auto">
          {header().verb}
        </span>
        <Show when={header().detail}>
          {(detail: () => string) => (
            <span class="acp-tl-trigger-detail" dir="auto" title={detail()}>
              {detail()}
            </span>
          )}
        </Show>
        <Show when={failed() && !expanded() && errorText()}>
          {(summary: () => string) => (
            <span class="acp-tl-tool-error-inline" dir="auto">
              {summarizeInlineText(summary(), 72)}
            </span>
          )}
        </Show>
        <Show when={hasDetails()}>
          <ctx.ui.Icon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size="small"
            class="acp-tl-trigger-chevron"
          />
        </Show>
      </button>

      <Show when={expanded() && hasDetails()}>
        <div class="acp-tl-tool-body" classList={{ "acp-tl-rail": shellView() === undefined }}>
          <Show when={showErrorCard()}>
            <div class="acp-tl-error-card" role="alert">
              <div class="acp-tl-error-card-title">{ctx.t("timeline.tool.error")}</div>
              <Show when={bodyErrorText()}>
                {(message: () => string) => (
                  <pre class="acp-tl-error-card-body" dir="auto">
                    {message()}
                  </pre>
                )}
              </Show>
            </div>
          </Show>

          <Show when={props.item.locations.length > 0}>
            <div class="acp-tl-tool-section">
              <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.locations")}</div>
              <div class="acp-tl-chip-list">
                <For each={props.item.locations}>
                  {(location) => (
                    <button
                      type="button"
                      class="acp-tl-location-chip"
                      onClick={() => openLocation(location.path, location.line)}
                      title={location.line != null ? `${location.path}:${location.line}` : location.path}
                    >
                      <ctx.ui.Icon name="file-document" size="small" />
                      <span class="acp-tl-location-path" dir="auto">
                        {location.path}
                        <Show when={location.line != null}>{`:${location.line}`}</Show>
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show
            when={shellView()}
            fallback={
              <Show when={formattedInput()}>
                {(input: () => { content: string; language?: string }) => (
                  <div class="acp-tl-tool-section">
                    <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.input")}</div>
                    <ctx.ui.Code content={input().content} language={input().language} class="acp-tl-code" />
                  </div>
                )}
              </Show>
            }
          >
            {(view: () => ShellCommandView) => <ShellCommandCard view={view()} />}
          </Show>

          <Show when={diffs().length > 0}>
            <div class="acp-tl-tool-section">
              <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.diff")}</div>
              <div class="acp-tl-diffs">
                <For each={diffs()}>
                  {(diff) => (
                    <div class="acp-tl-diff-block">
                      <button
                        type="button"
                        class="acp-tl-diff-path"
                        onClick={() => openLocation(diff.path)}
                        title={diff.path}
                      >
                        <ctx.ui.Icon name="file-document" size="small" />
                        <span dir="auto">{diff.path}</span>
                      </button>
                      <ctx.ui.Code content={formatUnifiedDiff(diff)} language="diff" class="acp-tl-code" />
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={shellView() === undefined}>
            <Show when={outputText().length > 0}>
              <div class="acp-tl-tool-section">
                <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.output")}</div>
                <ctx.ui.Code content={outputText()} class="acp-tl-code" />
              </div>
            </Show>
          </Show>

          <Show when={outputNonText().length > 0}>
            <div class="acp-tl-chip-list">
              <For each={outputNonText()}>{(block) => <ContentBlockChip block={block} />}</For>
            </div>
          </Show>

          <Show when={shellView() === undefined}>
            <Show when={formattedRawOutput()}>
              {(output: () => { content: string; language?: string }) => (
                <div class="acp-tl-tool-section">
                  <Show when={outputText().length === 0}>
                    <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.output")}</div>
                  </Show>
                  <ctx.ui.Code content={output().content} language={output().language} class="acp-tl-code" />
                </div>
              )}
            </Show>
          </Show>

          <Show when={props.item.terminals.length > 0}>
            <div class="acp-tl-tool-section">
              <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.terminals")}</div>
              <div class="acp-tl-chip-list">
                <For each={props.item.terminals}>
                  {(terminal) => (
                    <span class="acp-content-chip">
                      <ctx.ui.Icon name="terminal" size="small" />
                      <span class="acp-content-chip-label">{terminal.terminalId}</span>
                    </span>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={props.item.sessions.length > 0}>
            <div class="acp-tl-tool-section">
              <div class="acp-tl-tool-section-label">{ctx.t("timeline.tool.sessions")}</div>
              <div class="acp-tl-chip-list">
                <For each={props.item.sessions}>
                  {(ref) => (
                    <span class="acp-content-chip">
                      <ctx.ui.Icon name="sessions-stack" size="small" />
                      <span class="acp-content-chip-label">{ref.sessionId}</span>
                    </span>
                  )}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function ShellCopyButton(props: { text: string; label: string }) {
  const ctx = usePlugin<typeof definition>();
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const label = () => (copied() ? ctx.t("timeline.shell.copied") : props.label);

  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });

  const copy = () => {
    void ctx.system.copy(props.text);
    setCopied(true);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div class="acp-tl-shell-copy">
      <ctx.ui.Tooltip value={label()} placement="top">
        <ctx.ui.IconButton
          icon={copied() ? "check" : "copy"}
          size="small"
          variant="ghost-muted"
          label={label()}
          onClick={copy}
        />
      </ctx.ui.Tooltip>
    </div>
  );
}

/** 与宿主原生 shell 卡片一致：命令区在上、输出区在下，共用一个滚动区，每区各有一个复制按钮。 */
function ShellCommandCard(props: { view: ShellCommandView }) {
  const ctx = usePlugin<typeof definition>();

  return (
    <div class="acp-tl-shell" dir="ltr">
      <div
        class="acp-tl-shell-scroll"
        data-scrollable
        tabIndex={-1}
        role="region"
        aria-label={ctx.t("timeline.shell.scrollLabel")}
      >
        <Show when={props.view.command.length > 0}>
          <div class="acp-tl-shell-section acp-tl-shell-command">
            <ShellCopyButton text={props.view.command} label={ctx.t("timeline.shell.copyCommand")} />
            <pre class="acp-tl-shell-pre">
              <code>{props.view.command}</code>
            </pre>
          </div>
        </Show>
        <Show when={props.view.output.length > 0}>
          <div class="acp-tl-shell-section acp-tl-shell-result">
            <ShellCopyButton text={props.view.output} label={ctx.t("timeline.shell.copyOutput")} />
            <pre class="acp-tl-shell-pre">
              <code>{props.view.output}</code>
            </pre>
          </div>
        </Show>
      </div>
    </div>
  );
}

function PlanEntryRow(props: { entry: PlanEntryDto }) {
  const ctx = usePlugin<typeof definition>();
  const status = () => props.entry.status;

  return (
    <li class="acp-tl-plan-item" data-status={status()}>
      <span class="acp-tl-plan-marker">
        <Switch fallback={<span class="acp-tl-plan-dot" aria-hidden="true" />}>
          <Match when={status() === "completed"}>
            <ctx.ui.Icon name="circle-check" size="small" class="acp-tl-plan-icon-done" />
          </Match>
          <Match when={status() === "in_progress"}>
            <ctx.ui.Loader size="small" />
          </Match>
        </Switch>
      </span>
      <span class="acp-tl-plan-text" dir="auto">
        {props.entry.content}
      </span>
    </li>
  );
}

function PlanItem(props: { item: TimelinePlanItemDto }) {
  const ctx = usePlugin<typeof definition>();

  const progress = createMemo(() => {
    if (props.item.plan.type !== "items") return undefined;
    const total = props.item.plan.entries.length;
    const done = props.item.plan.entries.filter((entry) => entry.status === "completed").length;
    return ctx.t("timeline.plan.progress", { done, total });
  });

  return (
    <div class="acp-tl-card acp-tl-plan">
      <div class="acp-tl-card-header">
        <ctx.ui.Icon name="checklist" size="small" class="acp-tl-card-icon" />
        <span class="acp-tl-card-title">{ctx.t("timeline.plan.title")}</span>
        <Show when={progress()}>{(text: () => string) => <span class="acp-tl-card-meta">{text()}</span>}</Show>
        <Show when={props.item.plan.type === "markdown" && props.item.plan.path}>
          {(path: () => string) => (
            <span class="acp-tl-card-meta" dir="auto" title={path()}>
              {path()}
            </span>
          )}
        </Show>
      </div>
      <Show
        when={props.item.plan.type === "items"}
        fallback={
          <div class="acp-tl-plan-md">
            <ctx.ui.Markdown
              text={(props.item.plan as Extract<TimelinePlanItemDto["plan"], { type: "markdown" }>).content}
              class="acp-tl-markdown"
            />
          </div>
        }
      >
        <ul class="acp-tl-plan-list">
          <For each={(props.item.plan as Extract<TimelinePlanItemDto["plan"], { type: "items" }>).entries}>
            {(entry) => <PlanEntryRow entry={entry} />}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function CompactionItem(props: { item: TimelineCompactionItemDto }) {
  const ctx = usePlugin<typeof definition>();
  const [expanded, setExpanded] = createSignal(false);

  const label = () => {
    if (props.item.status === "in_progress") return ctx.t("timeline.compaction.inProgress");
    if (props.item.status === "failed") return ctx.t("timeline.compaction.failed");
    return ctx.t("timeline.compaction.title");
  };

  const hasSummary = () => props.item.summaryText.trim().length > 0;

  return (
    <div class="acp-tl-compaction" data-status={props.item.status}>
      <button
        type="button"
        class="acp-tl-compaction-bar"
        disabled={!hasSummary()}
        aria-expanded={hasSummary() ? expanded() : undefined}
        onClick={() => {
          if (hasSummary()) setExpanded((open) => !open);
        }}
      >
        <span class="acp-tl-compaction-line" aria-hidden="true" />
        <span class="acp-tl-compaction-label">
          <Show when={props.item.status === "in_progress"}>
            <ctx.ui.Loader size="small" />
          </Show>
          <Show when={props.item.status === "failed"}>
            <ctx.ui.Icon name="circle-exclamation" size="small" />
          </Show>
          <span>{label()}</span>
          <Show when={hasSummary()}>
            <ctx.ui.Icon name={expanded() ? "chevron-down" : "chevron-right"} size="small" />
          </Show>
        </span>
        <span class="acp-tl-compaction-line" aria-hidden="true" />
      </button>
      <Show when={props.item.error}>
        {(err: () => string) => (
          <div class="acp-tl-error-card" role="alert">
            <pre class="acp-tl-error-card-body" dir="auto">
              {err()}
            </pre>
          </div>
        )}
      </Show>
      <Show when={expanded() && hasSummary()}>
        <div class="acp-tl-rail">
          <ctx.ui.Markdown text={props.item.summaryText} class="acp-tl-thought-markdown" />
        </div>
      </Show>
    </div>
  );
}

function SessionMessageItem(props: { item: TimelineSessionMessageItemDto }) {
  const ctx = usePlugin<typeof definition>();
  const segments = createMemo(() => groupContentBlocks(props.item.content, props.item.text));

  return (
    <div class="acp-tl-card acp-tl-session-msg">
      <div class="acp-tl-card-header">
        <ctx.ui.Icon name="speech-bubble" size="small" class="acp-tl-card-icon" />
        <span class="acp-tl-card-title">{ctx.t("timeline.sessionMessage.title")}</span>
        <Show when={props.item.senderSessionId}>
          {(sender: () => string) => <span class="acp-tl-card-meta">{sender()}</span>}
        </Show>
      </div>
      <div class="acp-tl-session-msg-body">
        <Index each={segments()}>
          {(segment) => (
            <Show
              when={segment().kind === "text"}
              fallback={
                <div class="acp-tl-block-row">
                  <ContentBlockChip block={(segment() as Extract<ContentSegment, { kind: "block" }>).block} />
                </div>
              }
            >
              <ctx.ui.Markdown
                text={(segment() as Extract<ContentSegment, { kind: "text" }>).text}
                class="acp-tl-markdown"
              />
            </Show>
          )}
        </Index>
      </div>
    </div>
  );
}

export function TimelineItemView(props: { item: TimelineItemDto; session: () => MountedSession }) {
  return (
    <Switch>
      <Match when={props.item.type === "user_message"}>
        <UserMessageItem item={props.item as TimelineUserMessageItemDto} />
      </Match>
      <Match when={props.item.type === "agent_message"}>
        <AgentMessageItem item={props.item as TimelineAgentMessageItemDto} />
      </Match>
      <Match when={props.item.type === "agent_thought"}>
        <AgentThoughtItem item={props.item as TimelineAgentThoughtItemDto} />
      </Match>
      <Match when={props.item.type === "tool_call"}>
        <ToolCallItem item={props.item as TimelineToolCallItemDto} session={props.session} />
      </Match>
      <Match when={props.item.type === "plan"}>
        <PlanItem item={props.item as TimelinePlanItemDto} />
      </Match>
      <Match when={props.item.type === "compaction"}>
        <CompactionItem item={props.item as TimelineCompactionItemDto} />
      </Match>
      <Match when={props.item.type === "session_message"}>
        <SessionMessageItem item={props.item as TimelineSessionMessageItemDto} />
      </Match>
    </Switch>
  );
}
