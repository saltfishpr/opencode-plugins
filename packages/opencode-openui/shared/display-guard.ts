import {
  DISPLAY_LIMITS,
  OPENUI_PROFILE,
  OPENUI_PROTOCOL_VERSION,
  type Action,
  type ButtonNode,
  type CardDocument,
  type ChartSpec,
  type ControlNode,
  type DisplayNode,
  type EvaluateResponse,
  type FormField,
  type ImageData,
  type InlineRun,
  type OpenUIInputs,
  type Source,
  type TableCell,
  type TableColumn,
  type TableRow,
  type Tone,
} from "./display";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isString(value: unknown, max: number = DISPLAY_LIMITS.textChars): value is string {
  return typeof value === "string" && value.length <= max;
}

function isOptionalString(value: unknown, max: number = DISPLAY_LIMITS.textChars): value is string | undefined {
  return value === undefined || isString(value, max);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function isArrayOf<T>(value: unknown, max: number, check: (item: unknown, index: number) => item is T): value is T[] {
  return Array.isArray(value) && value.length <= max && value.every(check);
}

const TONES: readonly Tone[] = ["neutral", "info", "success", "warning", "error"];
export const BINDING_NAME_PATTERN = /^\$[a-zA-Z_][a-zA-Z0-9_]*$/;

export function isBindingName(value: unknown): value is string {
  return typeof value === "string" && BINDING_NAME_PATTERN.test(value);
}

function isBind(value: unknown): value is string | undefined {
  return value === undefined || isBindingName(value);
}

function isAction(value: unknown): value is Action {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["kind", "text"]) &&
    value.kind === "insertDraft" &&
    isString(value.text, DISPLAY_LIMITS.draftChars)
  );
}

function isSource(value: unknown): value is Source {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["title", "sourceName", "url"]) &&
    isString(value.title) &&
    isString(value.sourceName) &&
    isOptionalString(value.url, DISPLAY_LIMITS.urlChars)
  );
}

function isImageData(value: unknown): value is ImageData {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["src", "alt"]) &&
    isString(value.src, DISPLAY_LIMITS.urlChars) &&
    isString(value.alt)
  );
}

function isInlineRun(value: unknown): value is InlineRun {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "text":
      return (
        hasOnlyKeys(value, ["kind", "text", "bold", "muted", "strike"]) &&
        isString(value.text) &&
        (value.bold === undefined || isBoolean(value.bold)) &&
        (value.muted === undefined || isBoolean(value.muted)) &&
        (value.strike === undefined || isBoolean(value.strike))
      );
    case "icon":
      return (
        hasOnlyKeys(value, ["kind", "name", "label"]) && isString(value.name, 128) && isOptionalString(value.label, 256)
      );
    case "inlineImage":
      return (
        hasOnlyKeys(value, ["kind", "src", "alt", "size"]) &&
        isString(value.src, DISPLAY_LIMITS.urlChars) &&
        isString(value.alt) &&
        (value.size === undefined || value.size === "small" || value.size === "large")
      );
    case "metric":
      return (
        hasOnlyKeys(value, ["kind", "value", "label", "strike"]) &&
        isString(value.value, 256) &&
        isOptionalString(value.label, 256) &&
        (value.strike === undefined || isBoolean(value.strike))
      );
    case "tag":
      return (
        hasOnlyKeys(value, ["kind", "label", "tone"]) &&
        isString(value.label, 256) &&
        (value.tone === undefined || isOneOf(value.tone, TONES))
      );
    default:
      return false;
  }
}

function isInlineRuns(value: unknown, allowEmpty = true): value is InlineRun[] {
  return (
    Array.isArray(value) &&
    value.length <= DISPLAY_LIMITS.childrenPerNode &&
    (allowEmpty || value.length > 0) &&
    value.every(isInlineRun)
  );
}

function isChartSpec(value: unknown): value is ChartSpec {
  if (!isRecord(value)) return false;
  if (isOneOf(value.type, ["bar", "horizontalBar", "line", "area", "radar"] as const)) {
    if (!hasOnlyKeys(value, ["type", "labels", "series"])) return false;
    const labels = value.labels;
    if (!isArrayOf(labels, DISPLAY_LIMITS.chartPoints, (item): item is string => isString(item, 256))) return false;
    if (!labels.length) return false;
    return (
      isArrayOf(value.series, DISPLAY_LIMITS.chartSeries, (item): item is { name: string; values: number[] } => {
        return (
          isRecord(item) &&
          hasOnlyKeys(item, ["name", "values"]) &&
          isString(item.name, 256) &&
          Array.isArray(item.values) &&
          item.values.length === labels.length &&
          item.values.length <= DISPLAY_LIMITS.chartPoints &&
          item.values.every(isFiniteNumber)
        );
      }) && value.series.length > 0
    );
  }
  if (value.type === "scatter") {
    if (!hasOnlyKeys(value, ["type", "series"])) return false;
    return (
      isArrayOf(
        value.series,
        DISPLAY_LIMITS.chartSeries,
        (item): item is { name: string; points: { x: number; y: number; label?: string }[] } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["name", "points"]) &&
            isString(item.name, 256) &&
            isArrayOf(
              item.points,
              DISPLAY_LIMITS.chartPoints,
              (point): point is { x: number; y: number; label?: string } => {
                return (
                  isRecord(point) &&
                  hasOnlyKeys(point, ["x", "y", "label"]) &&
                  isFiniteNumber(point.x) &&
                  isFiniteNumber(point.y) &&
                  isOptionalString(point.label, 256)
                );
              },
            )
          );
        },
      ) && value.series.length > 0
    );
  }
  if (isOneOf(value.type, ["pie", "radial", "stackedBar"] as const)) {
    if (!hasOnlyKeys(value, ["type", "slices"])) return false;
    return (
      isArrayOf(
        value.slices,
        DISPLAY_LIMITS.chartPoints,
        (item): item is { label: string; value: number; tone?: Tone } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["label", "value", "tone"]) &&
            isString(item.label, 256) &&
            isFiniteNumber(item.value) &&
            (item.tone === undefined || isOneOf(item.tone, TONES))
          );
        },
      ) && value.slices.length > 0
    );
  }
  return false;
}

function isButtonNode(value: unknown): value is ButtonNode {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["kind", "label", "icon", "iconOnly", "disabled", "action", "variant", "tone", "size"]) &&
    value.kind === "button" &&
    isString(value.label, 512) &&
    isOptionalString(value.icon, 128) &&
    (value.iconOnly === undefined || isBoolean(value.iconOnly)) &&
    (value.disabled === undefined || isBoolean(value.disabled)) &&
    (value.action === undefined || isAction(value.action)) &&
    (value.variant === undefined || isOneOf(value.variant, ["primary", "secondary", "tertiary"] as const)) &&
    (value.tone === undefined || isOneOf(value.tone, ["normal", "destructive"] as const)) &&
    (value.size === undefined || isOneOf(value.size, ["extra-small", "small", "medium", "large"] as const))
  );
}

function isControlNode(value: unknown): value is ControlNode {
  if (!isRecord(value) || !isBind(value.bind)) return false;
  switch (value.kind) {
    case "slider":
      return (
        hasOnlyKeys(value, ["kind", "bind", "variant", "min", "max", "step", "value"]) &&
        isOneOf(value.variant, ["continuous", "discrete"] as const) &&
        isFiniteNumber(value.min) &&
        isFiniteNumber(value.max) &&
        value.min < value.max &&
        isFiniteNumber(value.step) &&
        value.step > 0 &&
        Array.isArray(value.value) &&
        value.value.length <= 8 &&
        value.value.every(isFiniteNumber)
      );
    case "select":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "placeholder", "size", "options"]) &&
        isOptionalString(value.value, 512) &&
        isOptionalString(value.placeholder, 512) &&
        (value.size === undefined || isOneOf(value.size, ["small", "medium", "large"] as const)) &&
        isArrayOf(
          value.options,
          DISPLAY_LIMITS.optionsPerField,
          (option): option is { value: string; label: string } => {
            return (
              isRecord(option) &&
              hasOnlyKeys(option, ["value", "label"]) &&
              isString(option.value, 512) &&
              isString(option.label, 512)
            );
          },
        )
      );
    case "input":
      return (
        hasOnlyKeys(value, ["kind", "bind", "inputType", "value", "placeholder"]) &&
        isOneOf(value.inputType, ["text", "email", "password", "number", "url"] as const) &&
        isOptionalString(value.value, DISPLAY_LIMITS.textChars) &&
        isOptionalString(value.placeholder, 512)
      );
    case "textarea":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "placeholder"]) &&
        isOptionalString(value.value, DISPLAY_LIMITS.textChars) &&
        isOptionalString(value.placeholder, 512)
      );
    case "datePicker":
      return (
        hasOnlyKeys(value, ["kind", "bind", "mode", "value"]) &&
        (value.mode === undefined || isOneOf(value.mode, ["single", "range"] as const)) &&
        (value.value === undefined ||
          isString(value.value, 128) ||
          (isRecord(value.value) &&
            hasOnlyKeys(value.value, ["start", "end"]) &&
            isString(value.value.start, 128) &&
            isString(value.value.end, 128)))
      );
    case "checkboxGroup":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "items"]) &&
        (value.value === undefined || (isRecord(value.value) && Object.values(value.value).every(isBoolean))) &&
        isArrayOf(
          value.items,
          DISPLAY_LIMITS.optionsPerField,
          (item): item is { name: string; label: string; description?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["name", "label", "description"]) &&
              isString(item.name, 256) &&
              isString(item.label, 512) &&
              isOptionalString(item.description, DISPLAY_LIMITS.textChars)
            );
          },
        )
      );
    case "radioGroup":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "items"]) &&
        isOptionalString(value.value, 512) &&
        isArrayOf(
          value.items,
          DISPLAY_LIMITS.optionsPerField,
          (item): item is { value: string; label: string; description?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["value", "label", "description"]) &&
              isString(item.value, 512) &&
              isString(item.label, 512) &&
              isOptionalString(item.description, DISPLAY_LIMITS.textChars)
            );
          },
        )
      );
    case "switchGroup":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "variant", "items"]) &&
        (value.value === undefined || (isRecord(value.value) && Object.values(value.value).every(isBoolean))) &&
        (value.variant === undefined || isOneOf(value.variant, ["clear", "card", "sunk"] as const)) &&
        isArrayOf(
          value.items,
          DISPLAY_LIMITS.optionsPerField,
          (item): item is { name: string; label?: string; description?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["name", "label", "description"]) &&
              isString(item.name, 256) &&
              isOptionalString(item.label, 512) &&
              isOptionalString(item.description, DISPLAY_LIMITS.textChars)
            );
          },
        )
      );
    case "chips":
    case "optionCards": {
      if (
        !hasOnlyKeys(value, ["kind", "bind", "multiple", "value", "items"]) ||
        !isBoolean(value.multiple) ||
        (value.value !== undefined &&
          !isString(value.value, 512) &&
          !isArrayOf(value.value, DISPLAY_LIMITS.optionsPerField, (item): item is string => isString(item, 512)))
      )
        return false;
      if (value.kind === "chips") {
        return isArrayOf(
          value.items,
          DISPLAY_LIMITS.optionsPerField,
          (item): item is { value: string; label: string; icon?: string; disabled?: boolean } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["value", "label", "icon", "disabled"]) &&
              isString(item.value, 512) &&
              isString(item.label, 512) &&
              isOptionalString(item.icon, 128) &&
              (item.disabled === undefined || isBoolean(item.disabled))
            );
          },
        );
      }
      return isArrayOf(
        value.items,
        DISPLAY_LIMITS.optionsPerField,
        (item): item is { value: string; title: string; subtitle?: string; top?: InlineRun; disabled?: boolean } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["value", "title", "subtitle", "top", "disabled"]) &&
            isString(item.value, 512) &&
            isString(item.title, 512) &&
            isOptionalString(item.subtitle, 512) &&
            (item.top === undefined || isInlineRun(item.top)) &&
            (item.disabled === undefined || isBoolean(item.disabled))
          );
        },
      );
    }
    case "editableTable":
      return (
        hasOnlyKeys(value, ["kind", "bind", "columns", "rows"]) &&
        isArrayOf(
          value.columns,
          DISPLAY_LIMITS.tableColumns,
          (
            column,
          ): column is {
            key: string;
            header: string;
            type: "text" | "number" | "date" | "select" | "url";
            options?: { value: string; label: string }[];
          } => {
            return (
              isRecord(column) &&
              hasOnlyKeys(column, ["key", "header", "type", "options"]) &&
              isString(column.key, 256) &&
              isString(column.header, 512) &&
              isOneOf(column.type, ["text", "number", "date", "select", "url"] as const) &&
              (column.options === undefined ||
                isArrayOf(
                  column.options,
                  DISPLAY_LIMITS.optionsPerField,
                  (option): option is { value: string; label: string } => {
                    return (
                      isRecord(option) &&
                      hasOnlyKeys(option, ["value", "label"]) &&
                      isString(option.value, 512) &&
                      isString(option.label, 512)
                    );
                  },
                ))
            );
          },
        ) &&
        isArrayOf(value.rows, DISPLAY_LIMITS.tableRows, (row): row is { id: string; values: (string | number)[] } => {
          return (
            isRecord(row) &&
            hasOnlyKeys(row, ["id", "values"]) &&
            isString(row.id, 256) &&
            Array.isArray(row.values) &&
            row.values.length <= DISPLAY_LIMITS.tableColumns &&
            row.values.every((item) => isString(item, 512) || isFiniteNumber(item))
          );
        })
      );
    default:
      return false;
  }
}

function isFormField(value: unknown): value is FormField {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["name", "label", "description", "control"]) &&
    isString(value.name, 256) &&
    isOptionalString(value.label, 512) &&
    isOptionalString(value.description, DISPLAY_LIMITS.textChars) &&
    isControlNode(value.control)
  );
}

type CountState = { nodes: number };

function validateDisplayNode(value: unknown, state: CountState, depth: number): value is DisplayNode {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  if (depth > DISPLAY_LIMITS.treeDepth) return false;
  state.nodes += 1;
  if (state.nodes > DISPLAY_LIMITS.displayNodes) return false;

  const children = (input: unknown): input is DisplayNode[] =>
    Array.isArray(input) &&
    input.length <= DISPLAY_LIMITS.childrenPerNode &&
    input.every((item) => validateDisplayNode(item, state, depth + 1));

  switch (value.kind) {
    case "card":
      return (
        hasOnlyKeys(value, ["kind", "children", "sources", "media", "layout", "surface"]) &&
        children(value.children) &&
        (value.sources === undefined || isArrayOf(value.sources, 32, isSource)) &&
        (value.media === undefined || isImageData(value.media)) &&
        (value.layout === undefined || isOneOf(value.layout, ["vertical", "horizontal"] as const)) &&
        (value.surface === undefined || isOneOf(value.surface, ["plain", "card", "sunk"] as const))
      );
    case "stack":
      return (
        hasOnlyKeys(value, ["kind", "direction", "gap", "children"]) &&
        isOneOf(value.direction, ["vertical", "horizontal"] as const) &&
        (value.gap === undefined || isOneOf(value.gap, ["small", "medium", "large"] as const)) &&
        children(value.children)
      );
    case "grid":
      return (
        hasOnlyKeys(value, ["kind", "columns", "children"]) &&
        (value.columns === undefined || isInteger(value.columns, 1, 12)) &&
        children(value.children)
      );
    case "tabs":
    case "accordion": {
      const allowed = value.kind === "tabs" ? ["kind", "items"] : ["kind", "items", "foldable"];
      return (
        hasOnlyKeys(value, allowed) &&
        (value.kind === "tabs" || value.foldable === undefined || isBoolean(value.foldable)) &&
        isArrayOf(
          value.items,
          DISPLAY_LIMITS.childrenPerNode,
          (item): item is { id: string; label: string; children: DisplayNode[] } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["id", "label", "children"]) &&
              isString(item.id, 256) &&
              isString(item.label, 512) &&
              children(item.children)
            );
          },
        )
      );
    }
    case "carousel":
      return (
        hasOnlyKeys(value, ["kind", "variant", "slides"]) &&
        (value.variant === undefined || isOneOf(value.variant, ["card", "sunk"] as const)) &&
        Array.isArray(value.slides) &&
        value.slides.length <= DISPLAY_LIMITS.childrenPerNode &&
        value.slides.every((slide) => children(slide))
      );
    case "steps":
      return (
        hasOnlyKeys(value, ["kind", "items"]) &&
        isArrayOf(
          value.items,
          DISPLAY_LIMITS.childrenPerNode,
          (item): item is { label: string; description?: string; status?: "done" | "current" | "upcoming" } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["label", "description", "status"]) &&
              isString(item.label, 512) &&
              isOptionalString(item.description, DISPLAY_LIMITS.textChars) &&
              (item.status === undefined || isOneOf(item.status, ["done", "current", "upcoming"] as const))
            );
          },
        )
      );
    case "list":
      return (
        hasOnlyKeys(value, ["kind", "ordered", "items"]) &&
        (value.ordered === undefined || isBoolean(value.ordered)) &&
        isArrayOf(
          value.items,
          DISPLAY_LIMITS.childrenPerNode,
          (item): item is { content: InlineRun[]; description?: InlineRun[]; action?: Action } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["content", "description", "action"]) &&
              isInlineRuns(item.content) &&
              (item.description === undefined || isInlineRuns(item.description)) &&
              (item.action === undefined || isAction(item.action))
            );
          },
        )
      );
    case "followUps":
      return (
        hasOnlyKeys(value, ["kind", "items"]) &&
        isArrayOf(value.items, DISPLAY_LIMITS.childrenPerNode, (item): item is { label: string; action?: Action } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["label", "action"]) &&
            isString(item.label, 512) &&
            (item.action === undefined || isAction(item.action))
          );
        })
      );
    case "keyValues":
      return (
        hasOnlyKeys(value, ["kind", "size", "header", "footer", "rows"]) &&
        (value.size === undefined || isOneOf(value.size, ["default", "small"] as const)) &&
        (value.header === undefined || isInlineRuns(value.header)) &&
        (value.footer === undefined || isInlineRuns(value.footer)) &&
        isArrayOf(value.rows, DISPLAY_LIMITS.tableRows, (row): row is { left: InlineRun[]; right: InlineRun[] } => {
          return (
            isRecord(row) && hasOnlyKeys(row, ["left", "right"]) && isInlineRuns(row.left) && isInlineRuns(row.right)
          );
        })
      );
    case "tags":
      return (
        hasOnlyKeys(value, ["kind", "items"]) &&
        isArrayOf(value.items, DISPLAY_LIMITS.childrenPerNode, (item): item is { label: string; tone?: Tone } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["label", "tone"]) &&
            isString(item.label, 512) &&
            (item.tone === undefined || isOneOf(item.tone, TONES))
          );
        })
      );
    case "heading":
      return (
        hasOnlyKeys(value, ["kind", "title", "subtitle", "variant"]) &&
        isString(value.title, 512) &&
        isOptionalString(value.subtitle, DISPLAY_LIMITS.textChars) &&
        (value.variant === undefined || isOneOf(value.variant, ["card", "inline"] as const))
      );
    case "text":
      return (
        hasOnlyKeys(value, ["kind", "content", "tone"]) &&
        isInlineRuns(value.content) &&
        (value.tone === undefined || isOneOf(value.tone, ["default", "muted", "strong"] as const))
      );
    case "markdown":
      return (
        hasOnlyKeys(value, ["kind", "text", "variant"]) &&
        isString(value.text) &&
        (value.variant === undefined || isOneOf(value.variant, ["clear", "card", "sunk"] as const))
      );
    case "callout":
      return (
        hasOnlyKeys(value, ["kind", "tone", "title", "description"]) &&
        isOneOf(value.tone, TONES) &&
        isOptionalString(value.title, 512) &&
        isOptionalString(value.description)
      );
    case "code":
      return (
        hasOnlyKeys(value, ["kind", "language", "code"]) &&
        isString(value.language, 128) &&
        isString(value.code, DISPLAY_LIMITS.sourceChars)
      );
    case "image":
      return (
        hasOnlyKeys(value, ["kind", "src", "alt", "layout"]) &&
        isOptionalString(value.src, DISPLAY_LIMITS.urlChars) &&
        isString(value.alt) &&
        (value.layout === undefined || isOneOf(value.layout, ["inline", "block"] as const))
      );
    case "gallery":
      return (
        hasOnlyKeys(value, ["kind", "images"]) &&
        isArrayOf(
          value.images,
          DISPLAY_LIMITS.childrenPerNode,
          (item): item is { src: string; alt?: string; details?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["src", "alt", "details"]) &&
              isString(item.src, DISPLAY_LIMITS.urlChars) &&
              isOptionalString(item.alt) &&
              isOptionalString(item.details)
            );
          },
        )
      );
    case "separator":
      return (
        hasOnlyKeys(value, ["kind", "orientation", "decorative"]) &&
        (value.orientation === undefined || isOneOf(value.orientation, ["horizontal", "vertical"] as const)) &&
        (value.decorative === undefined || isBoolean(value.decorative))
      );
    case "chart":
      return hasOnlyKeys(value, ["kind", "chart"]) && isChartSpec(value.chart);
    case "table":
      return (
        hasOnlyKeys(value, ["kind", "columns", "rows"]) &&
        isArrayOf(value.columns, DISPLAY_LIMITS.tableColumns, (column): column is TableColumn => {
          return (
            isRecord(column) &&
            hasOnlyKeys(column, ["id", "label", "type", "align"]) &&
            isString(column.id, 256) &&
            isString(column.label, 512) &&
            (column.type === undefined || isOneOf(column.type, ["string", "number", "action"] as const)) &&
            (column.align === undefined || isOneOf(column.align, ["start", "end"] as const))
          );
        }) &&
        isArrayOf(value.rows, DISPLAY_LIMITS.tableRows, (row): row is TableRow => {
          return (
            isRecord(row) &&
            hasOnlyKeys(row, ["id", "cells"]) &&
            isOptionalString(row.id, 256) &&
            Array.isArray(row.cells) &&
            row.cells.length <= DISPLAY_LIMITS.tableColumns &&
            row.cells.every((cell) => isInlineRuns(cell) || isButtonNode(cell))
          );
        })
      );
    case "form":
      return (
        hasOnlyKeys(value, ["kind", "name", "fields", "actions"]) &&
        isString(value.name, 256) &&
        isArrayOf(value.fields, DISPLAY_LIMITS.childrenPerNode, isFormField) &&
        children(value.actions)
      );
    case "buttons":
      return (
        hasOnlyKeys(value, ["kind", "direction", "items"]) &&
        isOneOf(value.direction, ["row", "column"] as const) &&
        isArrayOf(value.items, DISPLAY_LIMITS.childrenPerNode, isButtonNode)
      );
    case "button":
      return isButtonNode(value);
    default:
      return false;
  }
}

export function isDisplayNode(value: unknown): value is DisplayNode {
  return validateDisplayNode(value, { nodes: 0 }, 1);
}

export function isCardDocument(value: unknown): value is CardDocument {
  if (!isRecord(value) || !hasOnlyKeys(value, ["v", "profile", "root"])) return false;
  if (value.v !== OPENUI_PROTOCOL_VERSION || value.profile !== OPENUI_PROFILE) return false;
  if (!isRecord(value.root) || value.root.kind !== "card") return false;
  const state: CountState = { nodes: 0 };
  return validateDisplayNode(value.root, state, 1) && JSON.stringify(value).length <= DISPLAY_LIMITS.responseChars;
}

export function isValidInputs(value: unknown): value is OpenUIInputs {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > DISPLAY_LIMITS.bindings) return false;
  return entries.every(([key, input]) => {
    if (!isBindingName(key)) return false;
    if (isString(input, DISPLAY_LIMITS.sourceChars)) return true;
    return Array.isArray(input) && input.length === 1 && isFiniteNumber(input[0]);
  });
}

export function diagnosticLine(text: string, max: number = DISPLAY_LIMITS.diagnosticChars): string {
  const end = text.indexOf("\n");
  return (end < 0 ? text : text.slice(0, end)).slice(0, max);
}

export function isEvaluateResponse(value: unknown): value is EvaluateResponse {
  if (!isRecord(value) || value.v !== OPENUI_PROTOCOL_VERSION || value.profile !== OPENUI_PROFILE) return false;
  if (value.ok === true) {
    return hasOnlyKeys(value, ["v", "profile", "ok", "document"]) && isCardDocument(value.document);
  }
  if (value.ok !== false) return false;
  if (!hasOnlyKeys(value, ["v", "profile", "ok", "code", "at", "detail"])) return false;
  if (!isString(value.code, 128) || !value.code) return false;
  if (value.detail !== undefined && !isString(value.detail, DISPLAY_LIMITS.diagnosticChars)) return false;
  if (value.at !== undefined) {
    if (!isRecord(value.at) || !hasOnlyKeys(value.at, ["statement", "prop", "line"])) return false;
    if (!isOptionalString(value.at.statement, 256) || !isOptionalString(value.at.prop, 256)) return false;
    if (value.at.line !== undefined && !isInteger(value.at.line, 1, 1_000_000)) return false;
  }
  return true;
}
