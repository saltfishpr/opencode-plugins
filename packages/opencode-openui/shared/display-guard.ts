import { isAction, isSelectedItem, type Action } from "./actions";
import { isChartSpec } from "./chart";
import { isFormField } from "./controls";
import {
  OPENUI_PROFILE,
  OPENUI_PROTOCOL_VERSION,
  type ButtonNode,
  type CardDocument,
  type DisplayNode,
  type EvaluateResponse,
  type Source,
  type TableColumn,
  type TableRow,
} from "./display";
import {
  hasOnlyKeys,
  isArrayOf,
  isBoolean,
  isFiniteNumber,
  isInteger,
  isOneOf,
  isOptionalString,
  isRecord,
  isString,
} from "./guards";
import { isInlineRun, isTone, type ImageData, type InlineRun, type Tone } from "./inline";
import { isBindingName, utf8Length } from "./inputs";
import { PROTOCOL_LIMITS, RENDER_LIMITS } from "./limits";
import { isWebUrl } from "./url";

export function isCardDocument(value: unknown): value is CardDocument {
  return hasDocumentShape(value) && utf8Length(JSON.stringify(value)) <= PROTOCOL_LIMITS.responseBytes;
}

export function isEvaluateResponse(value: unknown): value is EvaluateResponse {
  if (!isRecord(value) || value.v !== OPENUI_PROTOCOL_VERSION || value.profile !== OPENUI_PROFILE) return false;
  if (value.ok === true) {
    return (
      hasOnlyKeys(value, ["v", "profile", "ok", "document"]) &&
      hasDocumentShape(value.document) &&
      utf8Length(JSON.stringify(value)) <= PROTOCOL_LIMITS.responseBytes
    );
  }
  if (value.ok !== false) return false;
  if (!hasOnlyKeys(value, ["v", "profile", "ok", "code", "at", "detail"])) return false;
  if (!isString(value.code, 128) || !value.code) return false;
  if (value.detail !== undefined && !isString(value.detail, PROTOCOL_LIMITS.diagnosticChars)) return false;
  if (value.at !== undefined) {
    if (!isRecord(value.at) || !hasOnlyKeys(value.at, ["statement", "prop", "line"])) return false;
    if (!isOptionalString(value.at.statement, 256) || !isOptionalString(value.at.prop, 256)) return false;
    if (value.at.line !== undefined && !isInteger(value.at.line, 1, 1_000_000)) return false;
  }
  return true;
}

function hasDocumentShape(value: unknown): value is CardDocument {
  if (!isRecord(value) || !hasOnlyKeys(value, ["v", "profile", "root", "rememberable"])) return false;
  if (value.rememberable !== undefined && !isArrayOf(value.rememberable, RENDER_LIMITS.bindings, isBindingName))
    return false;
  if (value.v !== OPENUI_PROTOCOL_VERSION || value.profile !== OPENUI_PROFILE) return false;
  if (!isRecord(value.root) || value.root.kind !== "card") return false;
  const state: CountState = { nodes: 0 };
  return validateDisplayNode(value.root, state, 1);
}

function isSource(value: unknown): value is Source {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["title", "sourceName", "url"]) &&
    isString(value.title) &&
    isString(value.sourceName) &&
    isOptionalString(value.url, RENDER_LIMITS.urlChars)
  );
}

function isImageData(value: unknown): value is ImageData {
  return isRecord(value) && hasOnlyKeys(value, ["src", "alt"]) && isWebUrl(value.src) && isString(value.alt);
}

function isGap(value: unknown): boolean {
  return value === undefined || (isFiniteNumber(value) && value >= 0 && value <= 48);
}

function isInlineRuns(value: unknown): value is InlineRun[] {
  return isArrayOf(value, RENDER_LIMITS.childrenPerNode, isInlineRun);
}

function isButtonNode(value: unknown): value is ButtonNode {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      "kind",
      "label",
      "icon",
      "iconOnly",
      "iconCategory",
      "shape",
      "disabled",
      "action",
      "variant",
      "tone",
      "size",
    ]) &&
    isOptionalString(value.iconCategory, 128) &&
    (value.shape === undefined || (value.iconOnly === true && isOneOf(value.shape, ["circle", "square"]))) &&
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

type CountState = { nodes: number };

function validateDisplayNode(
  value: unknown,
  state: CountState,
  depth: number,
  selectedIndex?: number,
): value is DisplayNode {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  if (selectedIndex !== undefined && value.kind !== "card") return false;
  if (depth > RENDER_LIMITS.treeDepth) return false;
  state.nodes += 1;
  if (state.nodes > RENDER_LIMITS.displayNodes) return false;

  const children = (input: unknown, firstSelectedIndex?: number): input is DisplayNode[] =>
    Array.isArray(input) &&
    input.length <= RENDER_LIMITS.childrenPerNode &&
    input.every((item, i) =>
      validateDisplayNode(
        item,
        state,
        depth + 1,
        firstSelectedIndex === undefined ? undefined : firstSelectedIndex + i,
      ),
    );

  switch (value.kind) {
    case "card":
      return (
        hasOnlyKeys(value, ["kind", "children", "sources", "media", "layout", "surface", "selectedItem"]) &&
        (selectedIndex === undefined
          ? value.selectedItem === undefined
          : isSelectedItem(value.selectedItem) && value.selectedItem.index === selectedIndex) &&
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
        hasOnlyKeys(value, ["kind", "columns", "children", "responsive", "gap", "action"]) &&
        (value.action === undefined || isAction(value.action)) &&
        (value.responsive === undefined || isBoolean(value.responsive)) &&
        isGap(value.gap) &&
        (value.columns === undefined || isInteger(value.columns, 1, 12)) &&
        children(value.children, value.action === undefined ? undefined : 0)
      );
    case "tabs":
    case "accordion": {
      const allowed = value.kind === "tabs" ? ["kind", "items"] : ["kind", "items", "foldable"];
      return (
        hasOnlyKeys(value, allowed) &&
        (value.kind === "tabs" || value.foldable === undefined || isBoolean(value.foldable)) &&
        isArrayOf(
          value.items,
          RENDER_LIMITS.childrenPerNode,
          (item): item is { id: string; label: string; children: DisplayNode[] } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["id", "label", "children"]) &&
              isString(item.id, 256) &&
              isString(item.label, 512) &&
              children(item.children)
            );
          },
        ) &&
        new Set(value.items.map((item) => item.id)).size === value.items.length
      );
    }
    case "carousel":
      return (
        hasOnlyKeys(value, ["kind", "variant", "slides", "gap", "action"]) &&
        isGap(value.gap) &&
        (value.action === undefined || isAction(value.action)) &&
        (value.variant === undefined || isOneOf(value.variant, ["card", "sunk"] as const)) &&
        Array.isArray(value.slides) &&
        value.slides.length <= RENDER_LIMITS.childrenPerNode &&
        value.slides.every((slide, i) =>
          value.action === undefined
            ? children(slide)
            : Array.isArray(slide) && slide.length === 1 && children(slide, i),
        )
      );
    case "steps":
      return (
        hasOnlyKeys(value, ["kind", "items"]) &&
        isArrayOf(
          value.items,
          RENDER_LIMITS.childrenPerNode,
          (item): item is { label: string; description?: string; status?: "done" | "current" | "upcoming" } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["label", "description", "status"]) &&
              isString(item.label, 512) &&
              isOptionalString(item.description, RENDER_LIMITS.textChars) &&
              (item.status === undefined || isOneOf(item.status, ["done", "current", "upcoming"] as const))
            );
          },
        )
      );
    case "list":
      return (
        hasOnlyKeys(value, ["kind", "ordered", "items", "size"]) &&
        (value.size === undefined || isOneOf(value.size, ["small", "default"])) &&
        (value.ordered === undefined || isBoolean(value.ordered)) &&
        isArrayOf(
          value.items,
          RENDER_LIMITS.childrenPerNode,
          (item): item is { content: InlineRun[]; description?: InlineRun[]; action?: Action } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["content", "description", "image", "actionLabel", "action"]) &&
              isOptionalString(item.actionLabel) &&
              (item.image === undefined || isImageData(item.image)) &&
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
        isArrayOf(value.items, RENDER_LIMITS.childrenPerNode, (item): item is { label: string; action: Action } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["label", "action"]) &&
            isString(item.label, 512) &&
            isAction(item.action)
          );
        })
      );
    case "keyValues":
      return (
        hasOnlyKeys(value, ["kind", "size", "header", "footer", "rows"]) &&
        (value.size === undefined || isOneOf(value.size, ["default", "small"] as const)) &&
        (value.header === undefined || isInlineRuns(value.header)) &&
        (value.footer === undefined || isInlineRuns(value.footer)) &&
        isArrayOf(value.rows, RENDER_LIMITS.tableRows, (row): row is { left: InlineRun[]; right: InlineRun[] } => {
          return (
            isRecord(row) && hasOnlyKeys(row, ["left", "right"]) && isInlineRuns(row.left) && isInlineRuns(row.right)
          );
        })
      );
    case "tags":
      return (
        hasOnlyKeys(value, ["kind", "items", "size"]) &&
        (value.size === undefined || isOneOf(value.size, ["sm", "md", "lg"])) &&
        isArrayOf(value.items, RENDER_LIMITS.childrenPerNode, (item): item is { label: string; tone?: Tone } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["label", "tone"]) &&
            isString(item.label, 512) &&
            (item.tone === undefined || isTone(item.tone))
          );
        })
      );
    case "heading":
      return (
        hasOnlyKeys(value, ["kind", "title", "subtitle", "variant"]) &&
        isString(value.title, 512) &&
        isOptionalString(value.subtitle, RENDER_LIMITS.textChars) &&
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
        hasOnlyKeys(value, ["kind", "text", "variant", "size"]) &&
        (value.size === undefined ||
          isOneOf(value.size, ["small", "default", "large", "small-heavy", "large-heavy"])) &&
        isString(value.text) &&
        (value.variant === undefined || isOneOf(value.variant, ["clear", "card", "sunk"] as const))
      );
    case "callout":
      return (
        hasOnlyKeys(value, ["kind", "tone", "title", "description", "dismissBind"]) &&
        (value.dismissBind === undefined || (isBindingName(value.dismissBind) && value.dismissBind.startsWith("$"))) &&
        isTone(value.tone) &&
        isOptionalString(value.title, 512) &&
        isOptionalString(value.description)
      );
    case "code":
      return (
        hasOnlyKeys(value, ["kind", "language", "code"]) &&
        isString(value.language, 128) &&
        isString(value.code, PROTOCOL_LIMITS.sourceChars)
      );
    case "image":
      return (
        hasOnlyKeys(value, ["kind", "src", "alt", "layout"]) &&
        (value.src === undefined || isWebUrl(value.src)) &&
        isString(value.alt) &&
        (value.layout === undefined || isOneOf(value.layout, ["inline", "block"] as const))
      );
    case "gallery":
      return (
        hasOnlyKeys(value, ["kind", "images"]) &&
        isArrayOf(
          value.images,
          RENDER_LIMITS.childrenPerNode,
          (item): item is { src: string; alt?: string; details?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["src", "alt", "details"]) &&
              isWebUrl(item.src) &&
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
        isArrayOf(value.columns, RENDER_LIMITS.tableColumns, (column): column is TableColumn => {
          return (
            isRecord(column) &&
            hasOnlyKeys(column, ["id", "label", "type", "align"]) &&
            isString(column.id, 256) &&
            isString(column.label, 512) &&
            (column.type === undefined || isOneOf(column.type, ["string", "number", "action"] as const)) &&
            (column.align === undefined || isOneOf(column.align, ["start", "end"] as const))
          );
        }) &&
        isArrayOf(value.rows, RENDER_LIMITS.tableRows, (row): row is TableRow => {
          return (
            isRecord(row) &&
            hasOnlyKeys(row, ["id", "cells"]) &&
            isOptionalString(row.id, 256) &&
            Array.isArray(row.cells) &&
            row.cells.length === (value.columns as TableColumn[]).length &&
            row.cells.every(
              (cell) => isInlineRuns(cell) || (isButtonNode(cell) && ++state.nodes <= RENDER_LIMITS.displayNodes),
            )
          );
        })
      );
    case "form":
      return (
        hasOnlyKeys(value, ["kind", "name", "fields", "actions"]) &&
        isString(value.name, 256) &&
        isArrayOf(value.fields, RENDER_LIMITS.childrenPerNode, isFormField) &&
        (state.nodes += value.fields.length) <= RENDER_LIMITS.displayNodes &&
        children(value.actions)
      );
    case "buttons":
      return (
        hasOnlyKeys(value, ["kind", "direction", "items"]) &&
        isOneOf(value.direction, ["row", "column"] as const) &&
        isArrayOf(value.items, RENDER_LIMITS.childrenPerNode, isButtonNode) &&
        (state.nodes += value.items.length) <= RENDER_LIMITS.displayNodes
      );
    case "button":
      return isButtonNode(value);
    default:
      return false;
  }
}
