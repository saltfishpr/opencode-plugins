import { isElementNode, isReactiveAssign, type ElementNode, type Store } from "@openuidev/lang-core";

import {
  DISPLAY_LIMITS,
  OPENUI_PROFILE,
  type ButtonNode,
  type CardDocument,
  type ChartSpec,
  type DisplayNode,
  type FormField,
  type InlineRun,
  type Tone,
} from "../shared/display";
import { isCardDocument, isRecord } from "../shared/display-guard";
import { components } from "./support";
import { ProgramError, type Declaration } from "./syntax";

function invalid(message: string, code = "invalid_component"): never {
  throw new ProgramError(code, message);
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid("Expected array");
}
function text(value: unknown): string {
  return typeof value === "string" ? value : invalid("Expected text");
}
function optional(value: unknown) {
  return value == null ? undefined : text(value);
}
function optionalFields<T extends object>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
}
function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : invalid("Expected finite number");
}
function flag(value: unknown) {
  return value == null ? undefined : typeof value === "boolean" ? value : invalid("Expected boolean");
}
function choice<const T extends string>(value: unknown, ...options: T[]): T | undefined {
  if (value == null) return undefined;
  return options.find((o) => o === value) ?? invalid(`Expected ${options.join(" / ")}`);
}
function element(value: unknown, ...types: string[]): ElementNode {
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
function imageUrl(value: unknown) {
  const src = text(value);
  if (!URL.canParse(src) || !["https:", "http:"].includes(new URL(src).protocol))
    invalid("Image source must be an HTTP(S) URL", "unsupported_url");
  return src;
}
function tone(value: unknown): Tone {
  return value === "danger" ? "error" : (choice(value, "neutral", "info", "success", "warning", "error") ?? "neutral");
}
function runs(value: unknown): InlineRun[] {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return [{ kind: "text", text: String(value) }];
  const { typeName, props: p } = element(value);
  switch (typeName) {
    case "Text":
    case "BoldText": {
      const bold = typeName === "BoldText";
      const subtextVariant = choice(p.subtextVariant, "text", "number", "metric");
      const result: InlineRun[] =
        p.variant === "number"
          ? [{ kind: "metric", value: text(p.value) }]
          : [{ kind: "text", text: text(p.value), bold }];
      if (p.subtext != null) {
        if (subtextVariant === "metric" || subtextVariant === "number")
          result.push({ kind: "metric", value: text(p.subtext) });
        else if (result[0].kind === "metric") result[0].label = text(p.subtext);
        else result.push({ kind: "text", text: text(p.subtext), muted: true });
      }
      return result;
    }
    case "Icon":
      return [{ kind: "icon", name: text(p.name) }];
    case "Tag":
      return [
        ...(p.icon == null ? [] : runs(element(p.icon, "Icon"))),
        { kind: "tag", label: text(p.text), tone: tone(p.variant) },
      ];
    case "Image":
      if (p.src == null) return [{ kind: "text", text: text(p.alt) }];
      return [{ kind: "inlineImage", src: imageUrl(p.src), alt: text(p.alt) }];
    case "IconText":
    case "ImageText":
    case "ImageTextLarge": {
      const prefix: InlineRun[] =
        typeName === "IconText"
          ? runs(element(p.icon, "Icon"))
          : [
              {
                kind: "inlineImage",
                src: imageUrl(p.src),
                alt: optional(p.alt) ?? "",
                size: typeName === "ImageTextLarge" ? "large" : "small",
              },
            ];
      prefix.push({ kind: "text", text: text(p.title), ...optionalFields({ bold: flag(p.bold) }) });
      if (p.subtitle != null) prefix.push({ kind: "text", text: text(p.subtitle), muted: true });
      return prefix;
    }
    case "MetricIndicatorInline":
    case "MetricIndicatorWithStrikethrough": {
      const result: InlineRun[] = [
        { kind: "metric", value: text(p.value), ...optionalFields({ label: optional(p.subtext) }) },
      ];
      if (p.previousValue != null) result.push({ kind: "metric", value: text(p.previousValue), strike: true });
      return result;
    }
    default:
      return invalid(typeName, "unsupported_inline");
  }
}

function button(value: unknown): ButtonNode {
  const { typeName, props: p } = element(value, "Button", "IconButton");
  if (!isRecord(p.action) || !Array.isArray(p.action.steps) || p.action.steps.length !== 1)
    invalid("Expected one action step", "unsupported_action");
  const step = p.action.steps[0];
  if (
    !isRecord(step) ||
    step.type !== "continue_conversation" ||
    Object.keys(step).some((k) => k !== "type" && k !== "message" && !(k === "context" && step[k] === undefined))
  )
    invalid("Expected @ToAssistant(message)", "unsupported_action");
  const message = text(step.message);
  if (Buffer.byteLength(message) > DISPLAY_LIMITS.draftChars) invalid("Draft exceeds 4 KiB", "limit");
  const iconOnly = typeName === "IconButton";
  return {
    kind: "button",
    label: text(iconOnly ? p.name : p.label),
    ...(iconOnly && { icon: text(element(p.icon, "Icon").props.name) }),
    iconOnly,
    variant: choice(p.variant, "primary", "secondary", "tertiary") ?? (iconOnly ? "secondary" : "primary"),
    ...optionalFields({ tone: choice(p.type, "normal", "destructive") }),
    size: choice(p.size, "extra-small", "small", "medium", "large") ?? "medium",
    action: { kind: "insertDraft", text: message },
  };
}

const seriesCharts = {
  BarChart: "bar",
  LineChart: "line",
  AreaChart: "area",
  HorizontalBarChart: "horizontalBar",
  RadarChart: "radar",
} as const;
function chart({ typeName, props: p }: ElementNode): ChartSpec {
  const datasets = p.datasets ?? p.series;
  if (Array.isArray(datasets) && datasets.length > DISPLAY_LIMITS.chartSeries)
    invalid("Too many chart series", "limit");
  if (typeName === "ScatterChart") {
    const series = array(p.datasets).map((s) => {
      const { name, points } = element(s, "ScatterSeries").props;
      return {
        name: text(name),
        points: array(points).map((point) => {
          const { x, y } = element(point, "Point").props;
          return { x: number(x), y: number(y) };
        }),
      };
    });
    if (series.reduce((n, s) => n + s.points.length, 0) > DISPLAY_LIMITS.chartPoints)
      invalid("Too many scatter points", "limit");
    return { type: "scatter", series };
  }
  const labels = array(p.labels).map(text);
  if (Object.hasOwn(seriesCharts, typeName)) {
    const series = array(p.series).map((s) => {
      const { category, values } = element(s, "Series").props;
      return { name: text(category), values: array(values).map(number) };
    });
    if (series.some((s) => s.values.length !== labels.length)) invalid("Expected one value per label in every series");
    if (series.length * labels.length > DISPLAY_LIMITS.chartPoints) invalid("Too many chart points", "limit");
    return { type: seriesCharts[typeName as keyof typeof seriesCharts], labels, series };
  }
  const values = array(p.values).map(number);
  if (labels.length !== values.length) invalid("Expected one value per label");
  return {
    type: typeName === "PieChart" ? "pie" : typeName === "RadialChart" ? "radial" : "stackedBar",
    slices: labels.map((label, i) => ({ label, value: values[i] })),
  };
}

function field(value: unknown, store: Store): FormField {
  const { label, input, hint } = element(value, "FormControl").props;
  const { typeName, props: p } = element(input, "Slider", "Select");
  if (!isReactiveAssign(p.value) || p.value.expr.k !== "StateRef" || p.value.expr.n !== "$value")
    invalid("Invalid direct binding", "unsupported_binding");
  const bind = p.value.target,
    current = store.get(bind);
  const common = { name: text(p.name), label: text(label), ...optionalFields({ description: optional(hint) }) };
  if (typeName === "Slider")
    return {
      ...common,
      control: {
        kind: "slider",
        bind,
        variant: choice(p.variant, "continuous", "discrete") ?? "continuous",
        min: number(p.min),
        max: number(p.max),
        step: number(p.step ?? 1),
        value: array(current).map(number),
      },
    };
  const options = array(p.items).map((item) => {
    const { value, label } = element(item, "SelectItem").props;
    return { value: text(value), label: text(label) };
  });
  return {
    ...common,
    control: {
      kind: "select",
      bind,
      options,
      value: text(current),
      ...optionalFields({ size: choice(p.size, "small", "medium", "large"), placeholder: optional(p.placeholder) }),
    },
  };
}

export function project(root: ElementNode, store: Store, statements: Declaration[]): CardDocument {
  function children(value: unknown) {
    return array(value).map(node);
  }
  function node(value: unknown): DisplayNode {
    const el = element(value);
    try {
      return projectElement(el);
    } catch (error) {
      if (error instanceof ProgramError && !error.at) {
        const statement = el.statementId ?? el.componentId?.split(".", 1)[0];
        if (statement)
          error.at = {
            statement: statement.slice(0, 256),
            ...optionalFields({ line: statements.find((s) => s.id === statement)?.line }),
          };
      }
      throw error;
    }
  }
  function projectElement(el: ElementNode): DisplayNode {
    const { typeName, props: p } = el;
    switch (typeName) {
      case "Card": {
        const sources =
          p.sources == null
            ? undefined
            : array(p.sources).map((source) => {
                if (!isRecord(source)) invalid("Expected card source");
                return {
                  title: text(source.title),
                  sourceName: text(source.sourceName),
                  ...optionalFields({ url: optional(source.url) }),
                };
              });
        return { kind: "card", children: children(p.children), ...optionalFields({ sources }) };
      }
      case "CardHeader":
      case "InlineHeader":
        return {
          kind: "heading",
          title: optional(p.title ?? p.heading) ?? "",
          ...optionalFields({ subtitle: optional(p.subtitle ?? p.description) }),
          variant: typeName === "CardHeader" ? "card" : "inline",
        };
      case "TextContent":
        return { kind: "markdown", text: text(p.text), variant: "clear" };
      case "MarkDownRenderer":
        return {
          kind: "markdown",
          text: text(p.textMarkdown),
          ...optionalFields({ variant: choice(p.variant, "clear", "card", "sunk") }),
        };
      case "TextCallout":
      case "Callout":
        return {
          kind: "callout",
          tone: tone(p.variant),
          ...optionalFields({ title: optional(p.title), description: optional(p.description) }),
        };
      case "Separator":
        return {
          kind: "separator",
          ...optionalFields({
            orientation: choice(p.orientation, "horizontal", "vertical"),
            decorative: flag(p.decorative),
          }),
        };
      case "CodeBlock":
        return { kind: "code", code: text(p.codeString), language: text(p.language) };
      case "Image":
      case "ImageBlock":
        return {
          kind: "image",
          layout: typeName === "Image" ? "inline" : "block",
          ...(p.src != null && { src: imageUrl(p.src) }),
          alt: optional(p.alt) ?? "",
        };
      case "ImageGallery":
        return {
          kind: "gallery",
          images: array(p.images).map((image) => {
            if (!isRecord(image) || Object.keys(image).some((k) => !["src", "alt", "details"].includes(k)))
              invalid("Invalid gallery image");
            return {
              src: imageUrl(image.src),
              ...optionalFields({ alt: optional(image.alt), details: optional(image.details) }),
            };
          }),
        };
      case "BarChart":
      case "HorizontalBarChart":
      case "LineChart":
      case "AreaChart":
      case "RadarChart":
      case "ScatterChart":
      case "PieChart":
      case "RadialChart":
      case "SingleStackedBarChart":
        return { kind: "chart", chart: chart(el) };
      case "Form":
        return {
          kind: "form",
          name: text(p.name),
          fields: array(p.fields ?? []).map((f) => field(f, store)),
          actions: [node(p.buttons)],
        };
      case "Buttons":
        return {
          kind: "buttons",
          direction: choice(p.direction, "row", "column") ?? "row",
          items: array(p.buttons).map(button),
        };
      case "IconButton":
      case "Button":
        return button(el);
      case "ListBlock":
        return {
          kind: "list",
          ordered: choice(p.variant, "number", "image") !== "image",
          items: array(p.items).map((item) => {
            const { title, subtitle } = element(item, "ListItem").props;
            return { content: runs(text(title)), ...(subtitle != null && { description: runs(text(subtitle)) }) };
          }),
        };
      case "FollowUpBlock":
        if (array(p.items).length) invalid("Follow-up clicks send a message", "unsupported_action");
        return { kind: "followUps", items: [] };
      case "Steps":
        return {
          kind: "steps",
          items: array(p.items).map((item) => {
            const { title, details } = element(item, "StepsItem").props;
            return { label: text(title), description: text(details) };
          }),
        };
      case "Tabs":
      case "SectionBlock":
      case "Accordion": {
        const itemName = typeName === "Tabs" ? "TabItem" : typeName === "Accordion" ? "AccordionItem" : "SectionItem";
        const items = array(p.items ?? p.sections).map((item) => {
          const { value, trigger, content } = element(item, itemName).props;
          return { id: text(value), label: text(trigger), children: children(content) };
        });
        if (new Set(items.map((i) => i.id)).size !== items.length) invalid("Duplicate item id");
        return typeName === "Tabs"
          ? { kind: "tabs", items }
          : { kind: "accordion", items, foldable: flag(p.isFoldable) ?? true };
      }
      case "Carousel":
        return {
          kind: "carousel",
          slides: array(p.children).map(children),
          ...optionalFields({ variant: choice(p.variant, "card", "sunk") }),
        };
      case "TagBlock":
        return { kind: "tags", items: array(p.tags).map((v) => ({ label: text(v) })) };
      case "EntityList": {
        const entityRow = (r: unknown) => {
          if (!isRecord(r) || Object.keys(r).some((k) => !["left", "right", "rightVariant"].includes(k)))
            invalid("Invalid entity row");
          return {
            left: runs(text(r.left)),
            right:
              choice(r.rightVariant, "text", "number") === "number"
                ? [{ kind: "metric" as const, value: text(r.right) }]
                : runs(text(r.right)),
          };
        };
        const line = (r: unknown) => {
          const row = entityRow(r);
          return [...row.left, ...row.right];
        };
        return {
          kind: "keyValues",
          ...optionalFields({ size: choice(p.size, "small", "default") }),
          ...(p.header != null && { header: line(p.header) }),
          ...(p.footer != null && { footer: line(p.footer) }),
          rows: array(p.rows ?? []).map(entityRow),
        };
      }
      case "Table": {
        const cols = array(p.columns).map((c) => element(c, "Col").props);
        const columns = cols.map((c, i) => ({
          id: String(i),
          label: text(c.label),
          ...optionalFields({ type: choice(c.type, "string", "number", "action") }),
        }));
        const data = cols.map((c) => (Array.isArray(c.data) ? c.data : [c.data]));
        const count = Math.max(0, ...data.map((c) => c.length));
        if (count > DISPLAY_LIMITS.tableRows || columns.length > DISPLAY_LIMITS.tableColumns)
          invalid("Table size limit", "limit");
        const rows = Array.from({ length: count }, (_, i) => ({
          cells: data.map((col) => {
            const cell = col[i];
            if (isElementNode(cell) && ["Button", "IconButton"].includes(cell.typeName)) return button(cell);
            return runs(cell ?? "");
          }),
        }));
        return { kind: "table", columns, rows };
      }
      case "OverviewCardBlock":
      case "SnippetCardBlock":
      case "ContextCardBlock":
      case "CompositeCardBlock":
      case "VisualCardBlock": {
        const itemName = typeName.endsWith("Block") ? `${typeName.slice(0, -5)}Item` : typeName;
        const cards = array(p.items).map((item) => node(element(item, itemName)));
        return choice(p.layout, "grid", "carousel") === "carousel"
          ? { kind: "carousel", slides: cards.map((c) => [c]) }
          : { kind: "grid", children: cards };
      }
      case "SnippetCardItem":
      case "OverviewCardItem":
      case "ContextCardItem":
      case "CompositeCardItem":
      case "VisualCardItem": {
        const content: DisplayNode[] = [];
        const body = Array.isArray(p.body) ? p.body : [p.body];
        for (const part of [p.lhs, p.rhs, p.title, p.tag, p.top, p.header, ...body, p.bottom]) {
          if (part != null) content.push(typeof part === "string" ? { kind: "text", content: runs(part) } : node(part));
        }
        if (p.bgImageAlt != null && p.bgImageSrc == null) invalid("Background alt requires an image");
        if (p.footer != null) {
          if (!isRecord(p.footer)) invalid("Expected composite card footer");
          const children = [p.footer.price, p.footer.button].filter((part) => part != null).map(node);
          if (children.length) content.push({ kind: "stack", direction: "horizontal", children });
        }
        return {
          kind: "card",
          ...(p.bgImageSrc != null && { media: { src: imageUrl(p.bgImageSrc), alt: optional(p.bgImageAlt) ?? "" } }),
          layout: typeName === "SnippetCardItem" ? "horizontal" : "vertical",
          children: content,
        };
      }
      case "Text":
      case "BoldText":
      case "Icon":
      case "Tag":
      case "IconText":
      case "ImageText":
      case "ImageTextLarge":
      case "MetricIndicatorInline":
      case "MetricIndicatorWithStrikethrough":
        return { kind: "text", content: runs(el) };
      default:
        return invalid(typeName, "unsupported_component");
    }
  }
  const document = { v: 1, profile: OPENUI_PROFILE, root: node(root) };
  if (!isCardDocument(document)) invalid("Display tree is invalid or exceeds chat-1 limits");
  return document;
}
