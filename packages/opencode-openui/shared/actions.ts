import { isFiniteNumber, isRecord } from "./guards";
import { utf8Length } from "./inputs";
import { PROTOCOL_LIMITS, RENDER_LIMITS } from "./limits";
import { isWebUrl } from "./url";

export type ActionData = null | boolean | number | string | ActionData[] | { [key: string]: ActionData };
export type ActionStep = { kind: "draft"; message: string; context?: ActionData } | { kind: "openUrl"; url: string };
export type Action = { steps: ActionStep[] };
export type SelectedItem = {
  index: number;
  id?: string;
  title?: string;
  subtitle?: string;
  value?: string;
  body?: string;
  tag?: string;
  header?: string;
  footer?: string;
  bodyCount?: number;
};
export type ActionExtras = { selectedItem?: SelectedItem; form?: { name: string; fields: Record<string, unknown> } };

// Bound expansion before serializing. A small SDK object can reference the same large child many times.
export function isActionData(value: unknown, maxBytes: number = PROTOCOL_LIMITS.draftBytes): value is ActionData {
  let left = maxBytes;
  function visit(v: unknown, depth: number): boolean {
    if (--left < 0 || depth > 12) return false;
    if (typeof v === "string") return (left -= v.length) >= 0;
    if (v === null || typeof v === "boolean" || isFiniteNumber(v)) return true;
    if (Array.isArray(v)) {
      if (v.length > left) return false;
      for (const item of v) if (!visit(item, depth + 1)) return false;
      return true;
    }
    if (!isRecord(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto !== null && proto !== Object.prototype) return false;
    const keys = Object.keys(v);
    return (
      keys.length <= 128 &&
      keys.every(
        (key) =>
          !(key in Object.prototype) && key !== "prototype" && (left -= key.length) >= 0 && visit(v[key], depth + 1),
      )
    );
  }
  return visit(value, 0) && utf8Length(JSON.stringify(value)) <= maxBytes;
}

export function isSelectedItem(v: unknown): v is SelectedItem {
  return (
    isRecord(v) &&
    Number.isInteger(v.index) &&
    (v.index as number) >= 0 &&
    (v.index as number) < RENDER_LIMITS.childrenPerNode &&
    Object.keys(v).every(
      (key) =>
        key === "index" ||
        (key === "bodyCount"
          ? Number.isInteger(v[key]) && (v[key] as number) >= 0 && (v[key] as number) <= RENDER_LIMITS.childrenPerNode
          : ["id", "title", "subtitle", "value", "body", "tag", "header", "footer"].includes(key) &&
            typeof v[key] === "string"),
    ) &&
    isActionData(v)
  );
}

function sortedData(_key: string, value: unknown): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, value[key]]),
  );
}

export type PreparedStep = { kind: "draft"; text: string } | { kind: "openUrl"; url: string };

/** Returns exactly the text to preview, insert or copy, or nothing if the whole plan cannot run. */
export function prepareAction(
  action: Action,
  extras: ActionExtras = {},
  contextLabel = "OpenUI data",
): PreparedStep[] | undefined {
  const steps: PreparedStep[] = [];
  for (const step of action.steps) {
    if (step.kind === "openUrl") {
      steps.push(step);
    } else {
      let text = step.message;
      const hasContext = step.context !== undefined || extras.form !== undefined || extras.selectedItem !== undefined;
      if (hasContext) {
        const data = { ...(step.context !== undefined && { provided: step.context }), ...extras };
        if (!isActionData(data)) return;
        text += `\n\n${contextLabel}\n${JSON.stringify(data, sortedData, 2)}`;
      }
      if (utf8Length(text) > PROTOCOL_LIMITS.draftBytes) return;
      steps.push({ kind: "draft", text });
    }
  }
  return steps;
}

export function isAction(value: unknown): value is Action {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.steps) ||
    !value.steps.length ||
    value.steps.length > PROTOCOL_LIMITS.actionSteps
  )
    return false;
  for (const step of value.steps) {
    if (!isRecord(step)) return false;
    if (step.kind === "openUrl") {
      if (Object.keys(step).length !== 2 || !isWebUrl(step.url)) return false;
    } else if (
      step.kind !== "draft" ||
      Object.keys(step).some((key) => !["kind", "message", "context"].includes(key)) ||
      typeof step.message !== "string" ||
      ("context" in step && !isActionData(step.context))
    )
      return false;
  }
  return prepareAction(value as Action) !== undefined;
}
