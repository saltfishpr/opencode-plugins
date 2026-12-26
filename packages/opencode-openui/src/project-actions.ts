import { isElementNode, type ElementNode } from "@openuidev/lang-core";

import {
  isAction,
  isActionData,
  isSelectedItem,
  type Action,
  type ActionStep,
  type SelectedItem,
} from "../shared/actions";
import { isRecord } from "../shared/guards";
import { PROTOCOL_LIMITS } from "../shared/limits";
import { isWebUrl } from "../shared/url";
import { invalid } from "./project-parts";

export function projectAction(raw: unknown, defaultMessage?: string): Action {
  let steps: ActionStep[];
  if (raw == null && defaultMessage !== undefined) {
    steps = [{ kind: "draft", message: defaultMessage }];
  } else {
    if (!isRecord(raw) || !Array.isArray(raw.steps) || !raw.steps.length)
      invalid("Expected a nonempty action plan", "unsupported_action");
    if (raw.steps.length > PROTOCOL_LIMITS.actionSteps) invalid("Too many action steps", "limit");
    steps = raw.steps.map((step): ActionStep => {
      if (!isRecord(step)) return invalid("Expected an action step", "unsupported_action");
      if (step.type === "open_url" && Object.keys(step).every((key) => key === "type" || key === "url")) {
        if (!isWebUrl(step.url) || !URL.canParse(step.url))
          invalid("Expected an absolute HTTP(S) URL", "unsupported_url");
        const url = new URL(step.url).href;
        if (!isWebUrl(url)) invalid("Invalid or oversized URL", "unsupported_url");
        return { kind: "openUrl", url };
      }
      if (
        step.type !== "continue_conversation" ||
        typeof step.message !== "string" ||
        Object.keys(step).some((key) => !["type", "message", "context"].includes(key))
      )
        invalid("Expected @ToAssistant or @OpenUrl", "unsupported_action");
      if (step.context === undefined) return { kind: "draft", message: step.message };
      if (!isActionData(step.context)) invalid("Expected bounded JSON context", "limit");
      return { kind: "draft", message: step.message, context: step.context };
    });
  }
  const plan = { steps };
  if (!isAction(plan)) invalid("Action text or context exceeds its byte limit", "limit");
  return plan;
}

function caption(part: unknown): string | undefined {
  if (typeof part === "string") return part;
  if (!isElementNode(part)) return;
  const p = part.props;
  return (
    [p.title ?? p.value ?? p.text ?? p.label ?? p.alt, p.subtext, p.previousValue]
      .filter((v): v is string => typeof v === "string")
      .join(" ") || undefined
  );
}

export function projectSelectedItem({ typeName, props: p }: ElementNode, index: number): SelectedItem {
  const data: SelectedItem = { index };
  if (typeof p.id === "string") data.id = p.id;
  switch (typeName) {
    case "SnippetCardItem":
    case "OverviewCardItem": {
      const title = p.lhs ?? p.top;
      data.title = caption(title);
      if (isElementNode(title) && typeof title.props.subtitle === "string") data.subtitle = title.props.subtitle;
      data.value = caption(p.rhs ?? p.bottom);
      break;
    }
    case "ContextCardItem":
      data.title = caption(p.title);
      data.body = caption(p.body);
      break;
    case "CompositeCardItem":
      data.header = caption(p.header);
      data.bodyCount = Array.isArray(p.body) ? p.body.length : 0;
      if (isRecord(p.footer))
        data.footer = [caption(p.footer.price), caption(p.footer.button)].filter(Boolean).join(" ") || undefined;
      break;
    case "VisualCardItem":
      data.tag = caption(p.tag);
      data.body = caption(p.body);
      break;
  }
  const summary = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
  if (!isSelectedItem(summary)) invalid("Selected item exceeds the context limit", "limit");
  return summary;
}
