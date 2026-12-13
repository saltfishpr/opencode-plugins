import { usePlugin, type MountedSession } from "@opencode/plugin/gui";
import { createMemo, createSignal, For, Index, Match, Show, Switch } from "solid-js";

import type {
  ContentBlockDto,
  PlanEntryDto,
  TimelineAgentMessageItemDto,
  TimelineAgentThoughtItemDto,
  TimelineCompactionItemDto,
  TimelineItemDto,
  TimelinePlanItemDto,
  TimelineSessionMessageItemDto,
  TimelineToolCallItemDto,
  TimelineUserMessageItemDto,
} from "../../../rpc.js";
import type { definition } from "../../definition.js";
import { ContentBlockChip } from "./content-chip.js";
import { DeferredMarkdown } from "./deferred-markdown.js";
import * as toolCall from "./tool-call/index.js";

type ContentSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "block"; readonly block: Exclude<ContentBlockDto, { type: "text" }> };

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
            <ctx.ui.Icon
              name={expanded() ? "chevron-down" : "chevron-right"}
              size="small"
              class="acp-tl-compaction-chevron"
            />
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

export function TimelineItemView(props: {
  item: TimelineItemDto;
  agentId: string | undefined;
  session: () => MountedSession;
}) {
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
        <toolCall.render
          item={props.item as TimelineToolCallItemDto}
          agentId={props.agentId}
          session={props.session()}
        />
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
