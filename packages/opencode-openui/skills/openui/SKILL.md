---
name: openui
description: 在 OpenCode Desktop 回复中展示图表、表格和分组内容，或提供可调预算、参数比较和草稿预览按钮时使用。
---

回复中使用 `openui` 围栏。每个围栏是一份独立的程序：第一行写 `root = Card([...])`，每行定义一个名称，可向后引用。字符串用 JSON 双引号，参数按位置填写，用 `null` 跳过可选参数。

### 展示比较

```openui
root = Card([CardHeader("会议时长（分钟）"), chart])
chart = HorizontalBarChart(["每日站会", "项目同步", "方案评审"], [Series("分钟", [15, 30, 45])])
```

### 调整预算并生成草稿

```openui
root = Card([CardHeader("上下文预算"), budget, status, form])
$history = [16]
$window = "64"
total = 32 + @First($history)
limit = $window == "128" ? 128 : 64
budget = TextContent("当前预算：" + total + "k")
status = total > limit ? Callout("warning", "超额", "请缩短历史或增大窗口") : Callout("success", "未超额", "预算在窗口内")
historyField = FormControl("历史预算（k）", Slider("history", "discrete", 0, 96, 8, null, null, null, $history))
windowField = FormControl("上下文窗口", Select("window", [SelectItem("64", "64k"), SelectItem("128", "128k")], null, null, $window))
draft = "采用 " + total + "k 的上下文预算，窗口 " + $window + "k。"
form = Form("budget", Buttons([Button("复制草稿", @ToAssistant(draft))]), [historyField, windowField])
```

- `Slider` 和 `Select` 必须放在根卡片始终可见的 `Form` → `FormControl` 中。每个 `$变量` 绑定一个控件。滑块默认值为单元素数字数组，必须在固定区间内并落在步长上；下拉默认值为某个固定 `SelectItem` 的 value。
- 表达式支持算术、比较、布尔运算、三元表达式和 `@First(array)`。按钮只接受显式 `@ToAssistant(文本)`：卡片会显示草稿预览和“复制草稿”按钮，点击后复制到剪贴板，不会自动发送消息。不要在代码里放入任务查询、工具、跳转、隐藏参数或支持位置之外的对象字面量。
- 参数类型是组件名时，必须传入组件调用，不能直接传字符串或对象。例如 `IconText` 的 `icon` 参数要写成 `Icon("activity")`：`IconText(Icon("activity"), null, null, "请求量", "128 万")`，不能写成 `IconText("activity", ...)`。`IconButton`、`Tag` 等组件的 `icon` 参数同理。
- 图表分类与每个系列等长，数值必须有限。图片用 HTTP(S) URL。`TextContent` 支持 Markdown。对象字面量用于 `ImageGallery` 图片、`EntityList` 行和表头表尾、`Card` 来源及 `CompositeCardItem` 页脚。非空 `FollowUpBlock` 有隐式发送动作，当前不可用。
- 单卡上限：32,000 字符、128 条声明、2,048 个 token、嵌套 32 层、16 个绑定、每个下拉 64 个选项、每个图表 512 个数据点。草稿最多 4 KiB，响应最多 64 KiB。

### 组件参数

以下位置顺序来自当前安装的 Chat 库。`—` 位置可以省略、传 `null`，或显式填写 Chat 的默认值。根卡片可放表单、图表、文本、表格、卡片组、标签页、轮播等；`Accordion` 放在 `TabItem` 或 `SectionItem` 内，行内组件放在表格单元格或对应卡片项内。

<!-- signatures:start -->

```text
Card(children: (TextContent | MarkDownRenderer | CardHeader | Callout | TextCallout | CodeBlock | Image | ImageBlock | ImageGallery | Separator | HorizontalBarChart | RadarChart | PieChart | RadialChart | SingleStackedBarChart | ScatterChart | AreaChart | BarChart | LineChart | Table | TagBlock | Form | Buttons | IconButton | Steps | InlineHeader | EntityList | EditableTable | SnippetCardBlock | OverviewCardBlock | ContextCardBlock | CompositeCardBlock | VisualCardBlock | ListBlock | FollowUpBlock | SectionBlock | Tabs | Carousel)[], sources?: {url?: string, title: string, sourceName: string}[])
CardHeader(title?: string, subtitle?: string)
InlineHeader(heading: string, description?: string)
TextContent(text: string)
MarkDownRenderer(textMarkdown: string, variant?: "clear" | "card" | "sunk")
Callout(variant: "info" | "warning" | "error" | "success" | "neutral", title: string, description: string)
TextCallout(variant?: "neutral" | "info" | "warning" | "success" | "danger", title?: string, description?: string)
Image(alt: string, src?: string)
ImageBlock(src: string, alt?: string)
ImageGallery(images: {src: string, alt?: string, details?: string}[])
Separator(orientation?: "horizontal" | "vertical", decorative?: boolean)
CodeBlock(language: string, codeString: string)
BarChart(labels: string[], series: Series[])
LineChart(labels: string[], series: Series[])
HorizontalBarChart(labels: string[], series: Series[])
AreaChart(labels: string[], series: Series[])
RadarChart(labels: string[], series: Series[])
PieChart(labels: string[], values: number[])
RadialChart(labels: string[], values: number[])
SingleStackedBarChart(labels: string[], values: number[])
ScatterChart(datasets: ScatterSeries[])
Series(category: string, values: (number | null)[])
ScatterSeries(name: string, points: Point[])
Point(x: number, y: number)
Form(name: string, buttons: Buttons, fields?: FormControl[] = [])
FormControl(label: string, input: Slider | Select, hint?: string)
Slider(name: string, variant: "continuous" | "discrete", min: number, max: number, step?: number, —, —, —, value?: $binding<number[]>)
Select(name: string, items: SelectItem[], placeholder?: string, —, value?: $binding<string>, size?: "small" | "medium" | "large")
SelectItem(value: string, label: string)
Buttons(buttons: Button[], direction?: "row" | "column")
Button(label: string, action?: ActionExpression, variant?: "primary" | "secondary" | "tertiary", type?: "normal" | "destructive", size?: "extra-small" | "small" | "medium" | "large")
IconButton(name: string, icon: Icon, action?: ActionExpression, variant?: "primary" | "secondary" | "tertiary", size?: "extra-small" | "small" | "medium" | "large")
Table(columns: Col[])
Col(label: string, data: any, type?: "string" | "number" | "action")
ListBlock(items: ListItem[], variant?: "number" | "image")
ListItem(title: string, subtitle?: string)
FollowUpBlock(items: FollowUpItem[])
SectionBlock(sections: SectionItem[], isFoldable?: boolean)
SectionItem(value: string, trigger: string, content: (TextContent | MarkDownRenderer | CardHeader | Callout | TextCallout | CodeBlock | Image | ImageBlock | ImageGallery | Separator | HorizontalBarChart | RadarChart | PieChart | RadialChart | SingleStackedBarChart | ScatterChart | AreaChart | BarChart | LineChart | Table | TagBlock | Form | Buttons | IconButton | Steps | InlineHeader | EntityList | EditableTable | SnippetCardBlock | OverviewCardBlock | ContextCardBlock | CompositeCardBlock | VisualCardBlock | ListBlock | FollowUpBlock | Tabs | Accordion)[])
Tabs(items: TabItem[])
TabItem(value: string, trigger: string, content: (TextContent | MarkDownRenderer | CardHeader | Callout | TextCallout | CodeBlock | Image | ImageBlock | ImageGallery | Separator | HorizontalBarChart | RadarChart | PieChart | RadialChart | SingleStackedBarChart | ScatterChart | AreaChart | BarChart | LineChart | Table | TagBlock | Form | Buttons | IconButton | Steps | InlineHeader | EntityList | EditableTable | SnippetCardBlock | OverviewCardBlock | ContextCardBlock | CompositeCardBlock | VisualCardBlock | ListBlock | FollowUpBlock | Accordion)[])
Accordion(items: AccordionItem[])
AccordionItem(value: string, trigger: string, content: (TextContent | MarkDownRenderer | CardHeader | Callout | TextCallout | CodeBlock | Image | ImageBlock | ImageGallery | Separator | HorizontalBarChart | RadarChart | PieChart | RadialChart | SingleStackedBarChart | ScatterChart | AreaChart | BarChart | LineChart | Table | TagBlock | Form | Buttons | IconButton | Steps | InlineHeader | EntityList | EditableTable | SnippetCardBlock | OverviewCardBlock | ContextCardBlock | CompositeCardBlock | VisualCardBlock | ListBlock | FollowUpBlock)[])
Steps(items: StepsItem[])
StepsItem(title: string, details: string)
Carousel(children: (TextContent | MarkDownRenderer | CardHeader | Callout | TextCallout | CodeBlock | Image | ImageBlock | ImageGallery | Separator | HorizontalBarChart | RadarChart | PieChart | RadialChart | SingleStackedBarChart | ScatterChart | AreaChart | BarChart | LineChart | Table | TagBlock | Form | Buttons | IconButton | Steps | InlineHeader | EntityList | EditableTable | SnippetCardBlock | OverviewCardBlock | ContextCardBlock | CompositeCardBlock | VisualCardBlock | ListBlock | FollowUpBlock)[][], variant?: "card" | "sunk")
TagBlock(tags: string[])
Tag(text: string, icon?: Icon, —, variant?: "neutral" | "info" | "success" | "warning" | "danger")
EntityList(rows?: {left: string, right: string, rightVariant?: "text" | "number" = "text"}[] = [], size?: "small" | "default" = "default", header?: {left: string, right: string, rightVariant?: "text" | "number" = "text"}, footer?: {left: string, right: string, rightVariant?: "text" | "number" = "text"})
Icon(name: string)
Text(variant?: "text" | "number" = "text", value: string, subtext?: string)
BoldText(variant?: "text" | "number" = "text", value: string, subtext?: string, subtextVariant?: "text" | "number" | "metric" = "text")
IconText(icon: Icon, —, —, title: string, subtitle?: string, bold?: boolean = false)
ImageText(src: string, alt?: string, title: string, subtitle?: string, bold?: boolean = false)
ImageTextLarge(src: string, alt?: string, title: string, subtitle?: string, bold?: boolean = false)
MetricIndicatorInline(value: string, subtext?: string)
MetricIndicatorWithStrikethrough(value: string, subtext?: string, previousValue?: string)
SnippetCardBlock(items: SnippetCardItem[], layout?: "grid" = "grid")
OverviewCardBlock(items: OverviewCardItem[], layout?: "grid" | "carousel" = "grid")
ContextCardBlock(items: ContextCardItem[], layout?: "grid" | "carousel" = "grid")
CompositeCardBlock(items: CompositeCardItem[], layout?: "grid" | "carousel" = "grid")
VisualCardBlock(items: VisualCardItem[], layout?: "grid" | "carousel" = "grid")
SnippetCardItem(id?: string, lhs: IconText | ImageText, rhs?: Text | BoldText)
OverviewCardItem(id?: string, top: IconText | ImageText | Text, bottom?: MetricIndicatorInline)
ContextCardItem(id?: string, title: string | Tag, body?: string, —, bgImageSrc?: string, bgImageAlt?: string)
CompositeCardItem(id?: string, header?: IconText | ImageText | ImageTextLarge | Text | Image, body?: (Text | BoldText | MetricIndicatorInline | IconText | Image | AreaChart | BarChart | LineChart | ListBlock | TagBlock | EntityList)[] = [], footer?: {price?: BoldText | MetricIndicatorWithStrikethrough, button?: Button})
VisualCardItem(body: BoldText, id?: string, bgImageSrc?: string, tag?: Tag, bgImageAlt?: string)
```

<!-- signatures:end -->
