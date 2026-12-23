import { hasOnlyKeys, isBoolean, isFiniteNumber, isOneOf, isOptionalString, isRecord, isString } from "./guards";
import { isWebUrl } from "./url";

const TONES = ["neutral", "info", "success", "warning", "error"] as const;
export type Tone = (typeof TONES)[number];

export type ImageData = { src: string; alt: string };

export type TextSize = "xs" | "sm" | "md" | "lg";
export type TagSize = "sm" | "md" | "lg";
export type IconRef = { name: string; category?: string };
export type IconVariant = "neutral" | "info" | "success" | "warning" | "danger" | "inverted" | "filled" | "soft";
export type Caption = { title: string; subtitle?: string; bold?: boolean; layout: "vertical" | "horizontal" };

export type InlineRun =
  | {
      kind: "text";
      text: string;
      bold?: boolean;
      muted?: boolean;
      strike?: boolean;
      size?: TextSize;
      tabular?: boolean;
    }
  | ({ kind: "icon"; label?: string; size?: TextSize | "xl"; variant?: IconVariant; caption?: Caption } & IconRef)
  | ({ kind: "inlineImage"; size?: number | "large"; caption?: Caption } & ImageData)
  | {
      kind: "metric";
      value: string;
      label?: string;
      previousValue?: string;
      variant?: "headline" | "number" | "change";
      size?: TextSize;
      trend?: { direction: "up" | "down"; value: number };
    }
  | { kind: "tag"; label: string; tone?: Tone; size?: TagSize; icon?: IconRef };

export function isTone(value: unknown): value is Tone {
  return isOneOf(value, TONES);
}

export function isInlineRun(value: unknown): value is InlineRun {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "text":
      return (
        hasOnlyKeys(value, ["kind", "text", "bold", "muted", "strike", "size", "tabular"]) &&
        (value.size === undefined || isOneOf(value.size, ["xs", "sm", "md", "lg"])) &&
        (value.tabular === undefined || isBoolean(value.tabular)) &&
        isString(value.text) &&
        (value.bold === undefined || isBoolean(value.bold)) &&
        (value.muted === undefined || isBoolean(value.muted)) &&
        (value.strike === undefined || isBoolean(value.strike))
      );
    case "icon":
      return (
        hasOnlyKeys(value, ["kind", "name", "category", "label", "size", "variant", "caption"]) &&
        isString(value.name, 128) &&
        isOptionalString(value.category, 128) &&
        isOptionalString(value.label, 256) &&
        (value.size === undefined || isOneOf(value.size, ["xs", "sm", "md", "lg", "xl"])) &&
        (value.variant === undefined ||
          isOneOf(value.variant, ["neutral", "info", "success", "warning", "danger", "inverted", "filled", "soft"])) &&
        (value.caption === undefined || isCaption(value.caption))
      );
    case "inlineImage":
      return (
        hasOnlyKeys(value, ["kind", "src", "alt", "size", "caption"]) &&
        (value.caption === undefined || isCaption(value.caption)) &&
        isWebUrl(value.src) &&
        isString(value.alt) &&
        (value.size === undefined ||
          value.size === "large" ||
          (isFiniteNumber(value.size) && value.size >= 16 && value.size <= 128))
      );
    case "metric":
      return (
        hasOnlyKeys(value, ["kind", "value", "label", "previousValue", "variant", "size", "trend"]) &&
        (value.size === undefined || isOneOf(value.size, ["xs", "sm", "md", "lg"])) &&
        (value.trend === undefined ||
          (isRecord(value.trend) &&
            hasOnlyKeys(value.trend, ["direction", "value"]) &&
            isOneOf(value.trend.direction, ["up", "down"]) &&
            isFiniteNumber(value.trend.value))) &&
        isString(value.value, 256) &&
        isOptionalString(value.label, 256) &&
        isOptionalString(value.previousValue, 256) &&
        (value.variant === undefined || isOneOf(value.variant, ["headline", "number", "change"]))
      );
    case "tag":
      return (
        hasOnlyKeys(value, ["kind", "label", "tone", "size", "icon"]) &&
        (value.size === undefined || isOneOf(value.size, ["sm", "md", "lg"])) &&
        (value.icon === undefined ||
          (isRecord(value.icon) &&
            hasOnlyKeys(value.icon, ["name", "category"]) &&
            isString(value.icon.name, 128) &&
            isOptionalString(value.icon.category, 128))) &&
        isString(value.label, 256) &&
        (value.tone === undefined || isTone(value.tone))
      );
    default:
      return false;
  }
}

function isCaption(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["title", "subtitle", "bold", "layout"]) &&
    isString(value.title) &&
    isOptionalString(value.subtitle) &&
    (value.bold === undefined || isBoolean(value.bold)) &&
    isOneOf(value.layout, ["vertical", "horizontal"])
  );
}
