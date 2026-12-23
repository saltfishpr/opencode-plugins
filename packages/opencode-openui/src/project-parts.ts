import { isElementNode, type ElementNode } from "@openuidev/lang-core";

import { isRecord } from "../shared/guards";
import type { IconRef, InlineRun, Tone } from "../shared/inline";
import { isWebUrl } from "../shared/url";
import { components } from "./support";
import { ProgramError } from "./syntax";

export function invalid(message: string, code = "invalid_component"): never {
  throw new ProgramError(code, message);
}
export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid("Expected array");
}
export function text(value: unknown): string {
  return typeof value === "string" ? value : invalid("Expected text");
}
export function optional(value: unknown) {
  return value == null ? undefined : text(value);
}
export function optionalFields<T extends object>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
}
export function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : invalid("Expected finite number");
}
export function flag(value: unknown) {
  return value == null ? undefined : typeof value === "boolean" ? value : invalid("Expected boolean");
}
export function choice<const T extends string>(value: unknown, ...options: T[]): T | undefined {
  if (value == null) return undefined;
  return options.find((o) => o === value) ?? invalid(`Expected ${options.join(" / ")}`);
}
export function element(value: unknown, ...types: string[]): ElementNode {
  if (!isElementNode(value) || value.partial || (types.length && !types.includes(value.typeName)))
    invalid(`Expected ${types.join(" / ") || "component"}`);
  const support = components.get(value.typeName);
  if (!support) invalid(value.typeName, "unsupported_component");
  for (const [key, prop] of Object.entries(value.props)) {
    if (prop != null && !support.supported.includes(key) && prop !== support.schema.properties?.[key]?.default)
      invalid(`${value.typeName}.${key}`, "unsupported_prop");
  }
  return value;
}
export function imageUrl(value: unknown) {
  const src = text(value);
  if (!isWebUrl(src)) invalid("Image source must be an HTTP(S) URL", "unsupported_url");
  return src;
}
export function tone(value: unknown): Tone {
  return value === "danger" ? "error" : (choice(value, "neutral", "info", "success", "warning", "error") ?? "neutral");
}
export function iconRef(value: unknown): IconRef {
  const { name, category } = element(value, "Icon").props;
  return { name: text(name), ...optionalFields({ category: optional(category) }) };
}

export function runs(value: unknown): InlineRun[] {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return [{ kind: "text", text: String(value) }];
  const { typeName, props: p } = element(value);
  switch (typeName) {
    case "Text":
    case "BoldText": {
      const size = choice(p.size, "xs", "sm", "md", "lg") ?? "sm";
      const tabular = choice(p.variant, "text", "number") === "number";
      const subtextVariant = choice(p.subtextVariant, "text", "number", "metric");
      const result: InlineRun[] = [{ kind: "text", text: text(p.value), bold: typeName === "BoldText", size, tabular }];
      if (p.subtext != null) {
        if (subtextVariant === "metric")
          result.push({ kind: "metric", value: text(p.subtext), ...(size !== "sm" && { size }) });
        else
          result.push({ kind: "text", text: text(p.subtext), muted: true, size, tabular: subtextVariant === "number" });
      }
      return result;
    }
    case "Icon":
      return [{ kind: "icon", ...iconRef(value) }];
    case "Tag":
      return [
        {
          kind: "tag",
          label: text(p.text),
          tone: tone(p.variant),
          ...optionalFields({
            size: choice(p.size, "sm", "md", "lg"),
            icon: p.icon == null ? undefined : iconRef(p.icon),
          }),
        },
      ];
    case "Image":
      if (p.src == null) return [{ kind: "text", text: text(p.alt) }];
      return [{ kind: "inlineImage", src: imageUrl(p.src), alt: text(p.alt) }];
    case "IconText":
    case "ImageText":
    case "ImageTextLarge": {
      const layout =
        typeName === "ImageTextLarge" ? "vertical" : (choice(p.layout, "horizontal", "vertical") ?? "horizontal");
      const caption = {
        title: text(p.title),
        layout,
        ...optionalFields({ subtitle: optional(p.subtitle), bold: flag(p.bold) }),
      };
      if (typeName === "IconText") {
        const size = choice(p.iconSize, "xs", "s", "sm", "m", "md", "l", "lg", "xl") ?? "md";
        return [
          {
            kind: "icon",
            ...iconRef(p.icon),
            caption,
            size: size === "s" ? "sm" : size === "m" ? "md" : size === "l" ? "lg" : size,
            variant:
              choice(p.iconVariant, "neutral", "info", "success", "warning", "danger", "inverted", "filled", "soft") ??
              "neutral",
          },
        ];
      }
      const size =
        typeName === "ImageTextLarge"
          ? "large"
          : Math.min(128, Math.max(16, p.imageSize == null ? 40 : number(p.imageSize)));
      return [{ kind: "inlineImage", src: imageUrl(p.src), alt: optional(p.alt) ?? "", size, caption }];
    }
    case "MetricIndicatorInline":
    case "MetricIndicatorWithStrikethrough": {
      let trend;
      if (p.trend != null) {
        if (!isRecord(p.trend) || Object.keys(p.trend).some((key) => !["direction", "value"].includes(key)))
          invalid("Invalid metric trend");
        const direction = choice(p.trend.direction, "up", "down") ?? invalid("Missing trend direction");
        trend = { direction, value: number(p.trend.value) };
      }
      return [
        {
          kind: "metric",
          variant: "headline",
          value: text(p.value),
          size: "lg",
          ...optionalFields({ label: optional(p.subtext), previousValue: optional(p.previousValue), trend }),
        },
      ];
    }
    default:
      return invalid(typeName, "unsupported_inline");
  }
}
