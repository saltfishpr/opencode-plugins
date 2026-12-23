import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";

// Names are a projection allowlist. Positional order and required arguments come from Chat.
export const displayProps: Record<string, string> = {
  Card: "children sources",
  CardHeader: "title subtitle",
  InlineHeader: "heading description",
  TextContent: "text",
  MarkDownRenderer: "textMarkdown variant",
  Callout: "variant title description",
  TextCallout: "variant title description",
  Image: "alt src",
  ImageBlock: "src alt",
  ImageGallery: "images",
  Separator: "orientation decorative",
  CodeBlock: "language codeString",
  BarChart: "labels series",
  LineChart: "labels series",
  HorizontalBarChart: "labels series",
  AreaChart: "labels series",
  RadarChart: "labels series",
  PieChart: "labels values",
  RadialChart: "labels values",
  SingleStackedBarChart: "labels values",
  ScatterChart: "datasets",
  Series: "category values",
  ScatterSeries: "name points",
  Point: "x y",
  Form: "name buttons fields",
  FormControl: "label input hint",
  Slider: "name variant min max step value",
  Select: "name items placeholder value size",
  SelectItem: "value label",
  Buttons: "buttons direction",
  Button: "label action variant type size",
  IconButton: "name icon action variant size",
  Table: "columns",
  Col: "label data type",
  ListBlock: "items variant",
  ListItem: "title subtitle",
  FollowUpBlock: "items",
  SectionBlock: "sections isFoldable",
  SectionItem: "value trigger content",
  Tabs: "items",
  TabItem: "value trigger content",
  Accordion: "items",
  AccordionItem: "value trigger content",
  Steps: "items",
  StepsItem: "title details",
  Carousel: "children variant",
  TagBlock: "tags",
  Tag: "text icon variant",
  EntityList: "rows size header footer",
  Icon: "name",
  Text: "variant value subtext",
  BoldText: "variant value subtext subtextVariant",
  IconText: "icon title subtitle bold",
  ImageText: "src alt title subtitle bold",
  ImageTextLarge: "src alt title subtitle bold",
  MetricIndicatorInline: "value subtext",
  MetricIndicatorWithStrikethrough: "value subtext previousValue",
  SnippetCardBlock: "items layout",
  OverviewCardBlock: "items layout",
  ContextCardBlock: "items layout",
  CompositeCardBlock: "items layout",
  VisualCardBlock: "items layout",
  SnippetCardItem: "id lhs rhs",
  OverviewCardItem: "id top bottom",
  ContextCardItem: "id title body bgImageSrc bgImageAlt",
  CompositeCardItem: "id header body footer",
  VisualCardItem: "body id bgImageSrc tag bgImageAlt",
};

export interface Schema {
  $ref?: string;
  type?: string | string[];
  enum?: string[];
  anyOf?: Schema[];
  default?: unknown;
  items?: Schema;
  prefixItems?: Schema[];
  minItems?: number;
  properties?: Record<string, Schema>;
  required?: string[];
}

export const definitions = openuiChatLibrary.toJSONSchema().$defs as Record<string, Schema>;
export const components = new Map(
  Object.entries(displayProps).map(([name, props]) => {
    const schema = definitions[name];
    const keys = Object.keys(schema.properties!);
    const supported = props.split(" ");
    if (supported.some((key) => !keys.includes(key))) throw new Error(`Invalid Chat support list: ${name}`);
    return [name, { schema, keys, supported }] as const;
  }),
);

export { openuiChatLibrary };
