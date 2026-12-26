import { isElementNode, isReactiveAssign, type ElementNode, type Store } from "@openuidev/lang-core";

import {
  OPENUI_PROFILE,
  OPENUI_PROTOCOL_VERSION,
  type ButtonNode,
  type CardDocument,
  type DisplayNode,
} from "../shared/display";
import { isCardDocument } from "../shared/display-guard";
import { isRecord } from "../shared/guards";
import type { OpenUIInputs } from "../shared/inputs";
import { PROTOCOL_LIMITS, RENDER_LIMITS } from "../shared/limits";
import { projectAction, projectSelectedItem } from "./project-actions";
import { projectChart } from "./project-chart";
import { projectField } from "./project-fields";
import {
  array,
  choice,
  element,
  flag,
  iconRef,
  imageUrl,
  invalid,
  number,
  optional,
  optionalFields,
  runs,
  text,
  tone,
} from "./project-parts";
import { ProgramError, type Declaration } from "./syntax";

function button(value: unknown): ButtonNode {
  const { typeName, props: p } = element(value, "Button", "IconButton");
  const iconOnly = typeName === "IconButton";
  const label = text(iconOnly ? p.name : p.label);
  const icon = iconOnly ? iconRef(p.icon) : undefined;
  return {
    kind: "button",
    label,
    ...optionalFields({ icon: icon?.name, iconCategory: icon?.category, shape: choice(p.shape, "circle", "square") }),
    iconOnly,
    variant: choice(p.variant, "primary", "secondary", "tertiary") ?? (iconOnly ? "secondary" : "primary"),
    ...optionalFields({ tone: choice(p.type, "normal", "destructive") }),
    size: choice(p.size, "extra-small", "small", "medium", "large") ?? "medium",
    action: projectAction(p.action, label),
  };
}

export function project(
  root: ElementNode,
  store: Store,
  statements: Declaration[],
  inputs: OpenUIInputs,
  rememberable: string[] = [],
): CardDocument {
  let nodes = 0,
    depth = 0;
  function children(value: unknown) {
    const items = array(value);
    if (items.length > RENDER_LIMITS.childrenPerNode) invalid("Too many child elements", "limit");
    return items
      .filter((child) => {
        if (!isElementNode(child) || child.typeName !== "Callout") return true;
        const visible = child.props.visible;
        if (visible == null) return true;
        const current = isReactiveAssign(visible) ? store.get(visible.target) : visible;
        if (typeof current !== "boolean")
          throw new ProgramError("invalid_component", "Callout.visible must be boolean", {
            statement: child.statementId ?? child.componentId?.split(".")[0] ?? "root",
            prop: "visible",
          });
        return current;
      })
      .map(node);
  }
  function node(value: unknown): DisplayNode {
    const el = element(value);
    try {
      if (++depth > RENDER_LIMITS.treeDepth || ++nodes > RENDER_LIMITS.displayNodes)
        invalid("Display tree limit exceeded", "limit");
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
    } finally {
      depth--;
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
      case "Label":
        return { kind: "text", tone: "strong", content: runs(text(p.text)) };
      case "TextContent":
        return {
          kind: "markdown",
          text: text(p.text),
          variant: "clear",
          ...optionalFields({ size: choice(p.size, "small", "default", "large", "small-heavy", "large-heavy") }),
        };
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
          ...(isReactiveAssign(p.visible) && { dismissBind: p.visible.target }),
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
        return { kind: "chart", chart: projectChart(el) };
      case "Form":
        return {
          kind: "form",
          name: text(p.name),
          fields: array(p.fields ?? []).map((f) => projectField(f, store, text(p.name), inputs)),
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
          ...optionalFields({ size: choice(p.size, "default", "small") }),
          items: array(p.items).map((item) => {
            const { title, subtitle, image, action, actionLabel } = element(item, "ListItem").props;
            if (image != null && (!isRecord(image) || Object.keys(image).some((key) => key !== "src" && key !== "alt")))
              invalid("Invalid list image");
            return {
              content: runs(text(title)),
              ...(subtitle != null && { description: runs(text(subtitle)) }),
              ...(image != null && { image: { src: imageUrl(image.src), alt: text(image.alt) } }),
              ...(action != null && {
                action: projectAction(action),
                actionLabel: optional(actionLabel) ?? text(title),
              }),
            };
          }),
        };
      case "FollowUpBlock":
        return {
          kind: "followUps",
          items: array(p.items).map((item) => {
            const label = text(element(item, "FollowUpItem").props.text);
            return { label, action: projectAction(undefined, label) };
          }),
        };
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
        return {
          kind: "tags",
          ...optionalFields({ size: choice(p.size, "sm", "md", "lg") }),
          items: array(p.tags).map((v) => ({ label: text(v) })),
        };
      case "EntityList": {
        const entityRow = (r: unknown) => {
          if (!isRecord(r) || Object.keys(r).some((k) => !["left", "right", "rightVariant"].includes(k)))
            invalid("Invalid entity row");
          return {
            left: runs(text(r.left)),
            right:
              choice(r.rightVariant, "text", "number") === "number"
                ? [{ kind: "metric" as const, variant: "number" as const, value: text(r.right) }]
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
        if (count > RENDER_LIMITS.tableRows || columns.length > RENDER_LIMITS.tableColumns)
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
        const action = p.action != null ? projectAction(p.action) : undefined;
        const needsItemData = action?.steps.some((step) => step.kind === "draft");
        const cards = array(p.items).map((item, index) => {
          const el = element(item, itemName);
          const card = node(el);
          if (action && card.kind === "card")
            card.selectedItem = needsItemData ? projectSelectedItem(el, index) : { index };
          return card;
        });
        let gap;
        if (p.gap != null) {
          const points =
            p.gap === "small"
              ? 4
              : p.gap === "medium"
                ? 8
                : p.gap === "large"
                  ? 16
                  : typeof p.gap === "string" && /^-?(?:\d+(?:\.\d+)?|\.\d+)px$/.test(p.gap)
                    ? Number(p.gap.slice(0, -2))
                    : p.gap;
          gap = Math.max(0, Math.min(48, number(points)));
        }
        return choice(p.layout, "grid", "carousel") === "carousel"
          ? { kind: "carousel", slides: cards.map((c) => [c]), ...optionalFields({ gap, action }) }
          : {
              kind: "grid",
              children: cards,
              responsive: flag(p.responsive) ?? true,
              ...optionalFields({ gap, action }),
            };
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
          ...(choice(p.bgColor, "gray") && { surface: "sunk" as const }),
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
  const document = { v: OPENUI_PROTOCOL_VERSION, profile: OPENUI_PROFILE, root: node(root), rememberable };
  if (Buffer.byteLength(JSON.stringify(document)) > PROTOCOL_LIMITS.responseBytes)
    invalid("Document exceeds the response size limit", "limit");
  if (!isCardDocument(document)) invalid("Display tree is invalid or exceeds chat-1 limits");
  return document;
}
