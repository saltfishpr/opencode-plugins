import { defineComponent } from "@openuidev/lang-core";
import { reactive } from "@openuidev/lang-core/runtime";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { z } from "zod";

import type { ArgumentReference } from "./syntax";

const chat = openuiChatLibrary.components;
function override(name: string, fields: z.ZodRawShape) {
  const base = chat[name];
  return defineComponent({ ...base, props: z.object({ ...base.props.shape, ...fields }) });
}

const selection = () => reactive(z.union([z.string(), z.array(z.string())]).optional());
const tableColumn = chat.EditableTable.props.shape.columns.unwrap().element;
const content = (name: string, prop: string, slides = false) => {
  const slot = chat[name].props.shape[prop].element;
  const items = z.array(z.union([...(slides ? slot.element : slot).options, chat.Label.ref]));
  return override(name, { [prop]: slides ? z.array(items) : items });
};

export const desktopChatLibrary = openuiChatLibrary.extend({
  components: {
    override: [
      content("Card", "children"),
      ...["TabItem", "AccordionItem", "SectionItem"].map((name) => content(name, "content")),
      content("Carousel", "children", true),
      override("FormControl", {
        input: z.union([...chat.FormControl.props.shape.input.options, chat.SwitchGroup.ref, chat.EditableTable.ref]),
      }),
      override("Chips", { value: selection() }),
      override("OptionCards", { value: selection() }),
      override("EditableTable", {
        columns: z
          .array(z.object({ ...tableColumn.shape, key: tableColumn.shape.key.unwrap().optional() }))
          .default([]),
        value: reactive(chat.EditableTable.props.shape.data.unwrap().optional()),
      }),
      ...["PieChart", "RadialChart", "SingleStackedBarChart"].map((name) =>
        override(name, {
          labels: z.union([chat[name].props.shape.labels, z.array(chat.Slice.ref)]),
          values: chat[name].props.shape.values.optional(),
        }),
      ),
    ],
  },
});

// New Chat components and props need a Desktop projector before becoming part of the profile.
export const displayProps: Record<string, string> = {
  Card: "children sources",
  CardHeader: "title subtitle",
  InlineHeader: "heading description",
  TextContent: "text size",
  MarkDownRenderer: "textMarkdown variant",
  Callout: "variant title description visible",
  TextCallout: "variant title description",
  Label: "text",
  Image: "alt src",
  ImageBlock: "src alt",
  ImageGallery: "images",
  Separator: "orientation decorative",
  CodeBlock: "language codeString",
  BarChart: "labels series variant xLabel yLabel height stackGroups",
  LineChart: "labels series variant xLabel yLabel height",
  HorizontalBarChart: "labels series variant xLabel yLabel",
  AreaChart: "labels series variant xLabel yLabel height",
  RadarChart: "labels series",
  PieChart: "labels values variant appearance",
  RadialChart: "labels values",
  SingleStackedBarChart: "labels values",
  ScatterChart: "datasets xLabel yLabel",
  Series: "category values",
  Slice: "category value",
  ScatterSeries: "name points",
  Point: "x y z",
  Form: "name buttons fields",
  FormControl: "label input hint",
  Input: "name placeholder type rules value",
  TextArea: "name placeholder rows rules value",
  DatePicker: "name mode rules value",
  Slider: "name variant min max step defaultValue label rules value",
  Select: "name items placeholder rules value size",
  SelectItem: "value label",
  CheckBoxGroup: "name items rules value",
  CheckBoxItem: "label description name defaultChecked",
  RadioGroup: "name items defaultValue rules value",
  RadioItem: "label description value",
  SwitchGroup: "name items variant value",
  SwitchItem: "label description name defaultChecked",
  Chips: "name type items rules defaultValue value",
  ChipItem: "value label icon disabled",
  OptionCards: "name type items rules defaultValue value",
  OptionCard: "value title subtitle topContent disabled",
  EditableTable: "name columns data value",
  Buttons: "buttons direction",
  Button: "label action variant type size",
  IconButton: "name icon action variant size shape",
  Table: "columns",
  Col: "label data type",
  ListBlock: "items variant size",
  ListItem: "title subtitle image actionLabel action",
  FollowUpBlock: "items",
  FollowUpItem: "text",
  SectionBlock: "sections isFoldable",
  SectionItem: "value trigger content",
  Tabs: "items",
  TabItem: "value trigger content",
  Accordion: "items",
  AccordionItem: "value trigger content",
  Steps: "items",
  StepsItem: "title details",
  Carousel: "children variant",
  TagBlock: "tags size",
  Tag: "text icon size variant",
  EntityList: "rows size header footer",
  Icon: "name category",
  Text: "variant value subtext subtextVariant size",
  BoldText: "variant value subtext subtextVariant size",
  IconText: "icon iconVariant iconSize title subtitle bold layout",
  ImageText: "src alt title subtitle bold layout imageSize",
  ImageTextLarge: "src alt title subtitle bold",
  MetricIndicatorInline: "value subtext trend",
  MetricIndicatorWithStrikethrough: "value subtext previousValue trend",
  SnippetCardBlock: "items layout responsive action gap",
  OverviewCardBlock: "items layout responsive action gap",
  ContextCardBlock: "items layout responsive action gap",
  CompositeCardBlock: "items layout responsive action gap",
  VisualCardBlock: "items layout responsive action gap",
  SnippetCardItem: "id lhs rhs",
  OverviewCardItem: "id top bottom",
  ContextCardItem: "id title body bgColor bgImageSrc bgImageAlt",
  CompositeCardItem: "id header body footer",
  VisualCardItem: "body id bgImageSrc tag bgImageAlt",
};

export interface Schema {
  $ref?: string;
  type?: string | string[];
  enum?: string[];
  const?: unknown;
  anyOf?: Schema[];
  default?: unknown;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
}

export const definitions = desktopChatLibrary.toJSONSchema().$defs as Record<string, Schema>;
export const components = new Map(
  Object.entries(displayProps).map(([name, props]) => {
    const schema = definitions[name];
    const keys = Object.keys(schema.properties!);
    const supported = props.split(" ");
    if (supported.some((key) => !keys.includes(key))) throw new Error(`Invalid Chat support list: ${name}`);
    return [name, { schema, keys, supported }] as const;
  }),
);

export function toRuntimeSource(source: string, argumentRefs: ArgumentReference[]) {
  // The SDK inlines aliases. Keep a read-only Callout.visible alias from becoming a write target.
  const offsets = argumentRefs
    .filter(({ call, index }) => call === "Callout" && components.get(call)?.keys[index] === "visible")
    .map(({ offset }) => offset)
    .sort((a, b) => a - b);
  let result = "";
  let start = 0;
  for (const offset of offsets) {
    result += source.slice(start, offset) + "!!";
    start = offset;
  }
  return result + source.slice(start);
}

export { openuiChatLibrary };
