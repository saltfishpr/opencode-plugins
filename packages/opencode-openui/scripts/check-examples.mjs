import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/evaluate.ts", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  plugins: [
    {
      name: "installed-runtime",
      setup(build) {
        build.onResolve({ filter: /^@openuidev\// }, ({ path }) => ({
          path: import.meta.resolve(path),
          external: true,
        }));
      },
    },
  ],
});
const { evaluateOpenUI } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`
);
const skill = await readFile(new URL("../skills/openui/SKILL.md", import.meta.url), "utf8");
const [meeting, budget] = [...skill.matchAll(/```openui\n([\s\S]*?)\n```/g)].map((m) => m[1]);
function rejectUndefined(value, path = "output") {
  assert.notEqual(value, undefined, path);
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) rejectUndefined(child, `${path}.${key}`);
  }
}
async function evaluate(source, inputs = {}) {
  const output = await evaluateOpenUI(source, inputs);
  rejectUndefined(output);
  return output;
}
async function success(source, inputs = {}) {
  const output = await evaluate(source, inputs);
  assert.equal(output.ok, true, JSON.stringify(output));
  return output.document.root.children;
}
const [, chart] = await success(meeting);
assert.deepEqual(chart.chart, {
  type: "horizontalBar",
  labels: ["每日站会", "项目同步", "方案评审"],
  series: [{ name: "分钟", values: [15, 30, 45] }],
});
for (const [inputs, total, limit, tone] of [
  [{}, 48, 64, "success"],
  [{ $history: [40] }, 72, 64, "warning"],
  [{ $history: [40], $window: "128" }, 72, 128, "success"],
]) {
  const [, value, status, form] = await success(budget, inputs);
  assert.equal(value.text, `当前预算：${total}k`);
  assert.equal(status.tone, tone);
  assert.deepEqual(form.fields[0].control.value, [total - 32]);
  assert.equal(form.fields[1].control.value, String(limit));
  assert.deepEqual(form.actions[0].items[0].action, {
    kind: "insertDraft",
    text: `采用 ${total}k 的上下文预算，窗口 ${limit}k。`,
  });
}
for (const [name, type] of Object.entries({
  BarChart: "bar",
  LineChart: "line",
  AreaChart: "area",
  RadarChart: "radar",
  HorizontalBarChart: "horizontalBar",
})) {
  const [c] = await success(`root = Card([${name}(["A"], [Series("X", [1]), Series("Y", [2])])])`);
  assert.equal(c.chart.type, type);
  assert.equal(c.chart.series.length, 2);
}
for (const [name, type] of Object.entries({
  PieChart: "pie",
  RadialChart: "radial",
  SingleStackedBarChart: "stackedBar",
})) {
  const [c] = await success(`root = Card([${name}(["A"], [3])])`);
  assert.equal(c.chart.type, type);
  assert.deepEqual(c.chart.slices[0], { label: "A", value: 3 });
}
const [scatter] = await success('root = Card([ScatterChart([ScatterSeries("S", [Point(3, 5)])])])');
assert.equal(scatter.chart.type, "scatter");
assert.deepEqual(scatter.chart.series[0].points, [{ x: 3, y: 5 }]);
const [tabs, carousel, table, grid] = await success(`root = Card([tabs, slides, data, cards])
tabs = Tabs([TabItem("overview", "Overview", [Accordion([AccordionItem("one", "Details", [MarkDownRenderer("**Hi**")])])])])
slides = Carousel([[ImageBlock("https://example.org/image.png", "Example")], [Separator()]])
data = Table([Col("Name", [BoldText(null, "Tea")]), Col("Price", [2], "number")])
cards = ContextCardBlock([ContextCardItem("a", Tag("Sale"), "One"), ContextCardItem("b", "Two")])`);
assert.equal(tabs.items[0].children[0].kind, "accordion");
assert.equal(tabs.items[0].children[0].items[0].children[0].kind, "markdown");
assert.equal(carousel.slides[0][0].kind, "image");
assert.equal(table.rows[0].cells[0][0].bold, true);
assert.equal(grid.kind, "grid");
assert.equal(grid.children[0].children[0].content[0].kind, "tag");
const [list, steps, sections, tags, gallery, entities] = await success(
  `root = Card([ListBlock([ListItem("A", "B")]), Steps([StepsItem("C", "D")]), SectionBlock([SectionItem("e", "E", [CodeBlock("js", "42")])], false), TagBlock(["F"]), ImageGallery([{src: "https://example.com/a.png", alt: "A"}]), EntityList([{left: "Total", right: "24", rightVariant: "number"}], "default", {left: "Name", right: "Qty", rightVariant: "text"})])`,
);
assert.equal(list.ordered, true);
assert.equal(steps.items[0].description, "D");
assert.equal(sections.foldable, false);
assert.equal(sections.items[0].children[0].kind, "code");
assert.equal(tags.items[0].label, "F");
assert.equal(gallery.kind, "gallery");
assert.equal(gallery.images[0].alt, "A");
assert.equal(entities.kind, "keyValues");
assert.equal(entities.rows[0].right[0].kind, "metric");
assert.equal(entities.header[0].text, "Name");
const [snippet, overview, composite, visual] =
  await success(`root = Card([SnippetCardBlock([s, s]), OverviewCardBlock([o, o], "carousel"), CompositeCardBlock([c, c]), VisualCardBlock([v, v])])
s = SnippetCardItem(null, IconText(Icon("star"), null, null, "Tea"), BoldText(null, "New"))
o = OverviewCardItem(null, Text(null, "Sales"), MetricIndicatorInline("24", "cups"))
c = CompositeCardItem(null, ImageTextLarge("https://example.org/a.png", "Cup", "Tea"), [Text(null, "Hot")])
v = VisualCardItem(BoldText(null, "Tea"), null, "https://example.org/b.png", Tag("New"), "Cup")`);
assert.equal(snippet.children[0].children[0].content[0].kind, "icon");
assert.equal(overview.slides[0][0].children[1].content[0].kind, "metric");
assert.equal(composite.children[0].children[0].content[0].size, "large");
assert.equal(visual.children[0].media.alt, "Cup");
const expand = Array.from({ length: 12 }, (_, i) => `v${i + 1} = v${i} + v${i}`).join("\n");
for (const minus of ["5-2", "5\n-2"]) {
  const [total, buttons] = await success(
    `root = Card([TextContent(label), Buttons([Button("Copy", @ToAssistant(label))])])\nlabel = "Total: " + amount\namount = (${minus}) * 3`,
  );
  assert.equal(total.text, "Total: 9");
  assert.equal(buttons.items[0].action.text, total.text);
}
const slider = `root = Card([Form("f", Buttons([]), [FormControl("Ratio", Slider(name, "continuous", 0, cap, step, null, null, null, $ratio))])])\nname = "ratio"\ncap = 1\nstep = 0.1\n$ratio = [0]`;
const [sliderForm] = await success(slider, { $ratio: [Math.fround(0.3)] });
assert.ok(Math.abs(sliderForm.fields[0].control.value[0] - 0.3) < Number.EPSILON);
const [discrete] = await success(slider.replace('"continuous"', '"discrete"'), { $ratio: [Math.fround(0.3)] });
assert.deepEqual(discrete.fields[0].control.value, sliderForm.fields[0].control.value);
const [continuous] = await success(slider.replace("step = 0.1", "step = 0.5"), { $ratio: [0.5] });
assert.equal(continuous.fields[0].control.step, 0.5);
const [md, first, defaults] = await success(
  `root = Card([TextContent("**paid**"), TextContent(@First(["chosen", 42])), Table([Col("Values", [Text("text", "Hi", null, null, "sm"), IconText(Icon("star"), "neutral", "m", "Title", "Sub", false, "horizontal"), BoldText("number", "$20", "+12%", "metric"), Image("Pending")])])])`,
);
assert.deepEqual(md, { kind: "markdown", variant: "clear", text: "**paid**" });
assert.equal(first.text, "chosen");
assert.equal(defaults.rows[0].cells[0][0].text, "Hi");
assert.equal(defaults.rows[1].cells[0][0].kind, "icon");
assert.deepEqual(defaults.rows[2].cells[0][1], { kind: "metric", value: "+12%" });
assert.deepEqual(defaults.rows[3].cells[0], [{ kind: "text", text: "Pending" }]);
const sources = [
  { title: "Manual", sourceName: "Docs", url: "https://example.com" },
  { title: "Notes", sourceName: "Local" },
];
const sourced = await evaluate(
  `root = Card([CompositeCardBlock([item, item])], ${JSON.stringify(sources)})\nitem = CompositeCardItem(null, Text(null, "Header"), [], {price: BoldText(null, "$2"), button: Button("Buy", @ToAssistant("buy"))})`,
);
assert.equal(sourced.ok, true, JSON.stringify(sourced));
assert.deepEqual(sourced.document.root.sources, sources);
const footer = sourced.document.root.children[0].children[0].children.at(-1);
assert.equal(footer.direction, "horizontal");
assert.equal(footer.children[0].content[0].text, "$2");
assert.deepEqual(footer.children[1].action, { kind: "insertDraft", text: "buy" });
const metrics = `root = Card([InlineHeader("服务健康度", "最近 15 分钟"), metrics, rows, notes])
metrics = OverviewCardBlock([OverviewCardItem(null, IconText(Icon("activity"), null, null, "请求量", "128 万"), MetricIndicatorInline("+12.4%", "较昨日")), OverviewCardItem(null, IconText(Icon("check-circle"), null, null, "成功率", "99.2%"), MetricIndicatorInline("-0.1%", "较昨日"))])
rows = EntityList([{left: "华东", right: "48 万", rightVariant: "number"}], "default", {left: "区域", right: "调用量", rightVariant: "number"}, {left: "合计", right: "108 万", rightVariant: "number"})
notes = SectionBlock([SectionItem("note1", "口径说明", [TextContent("数据为 5 分钟粒度聚合。")])])`;
const [metricsHeader, metricsGrid, metricsRows, metricsNotes] = await success(metrics);
assert.equal(metricsHeader.kind, "heading");
assert.equal(metricsGrid.kind, "grid");
assert.equal(metricsGrid.children[0].children[0].content[0].kind, "icon");
assert.equal(metricsRows.kind, "keyValues");
assert.equal(metricsRows.rows[0].right[0].kind, "metric");
assert.equal(metricsNotes.kind, "accordion");
const badIcon = metrics.replace('IconText(Icon("activity"),', 'IconText("activity",');
const badIconResult = await evaluate(badIcon);
assert.equal(badIconResult.code, "invalid_argument");
assert.match(badIconResult.detail, /expected Icon/);
const plot = (n) => `root = Card([plot])\nplot = BarChart(["Q1"], [${Array(n).fill('Series("A", [1])').join(", ")}])`;
assert.equal((await success(plot(16)))[0].chart.series.length, 16);
const over = await evaluate(plot(17));
assert.equal(over.code, "limit");
assert.deepEqual(over.at, { statement: "plot", line: 2 });
for (const [source, inputs, code] of [
  [slider, { $ratio: [0.31] }, "invalid_value"],
  ['root = Card([TextContent("' + "漢".repeat(22000) + '")])', {}, "limit"],
  [slider.replace("0, cap", "0, @First($ratio)"), {}, "unsupported_binding"],
  [
    'root = Card([true ? TextContent("OK") : BarChart(["Jan", "Feb"], [Series("Sales", [1])])])',
    {},
    "invalid_component",
  ],
  ['root = Card([EntityList([{left:"Price", right:"12", rightVariant:"curr" + "ency"}])])', {}, "invalid_component"],
  ['root = Card([Table([Col("A", [Text(null,"Hi",null,null,"lg")])])])', {}, "unsupported_prop"],
  ['root = Card([Buttons([Button("Copy", @ToAssistant("' + "x".repeat(4100) + '"))])])', {}, "limit"],
  [meeting + " !", {}, "syntax"],
  [meeting.slice(0, -1), {}, "syntax"],
  [meeting.replace("15, 30", "15 30"), {}, "syntax"],
  [meeting + '\nbad = true ? 1 : @OpenUrl("x")', {}, "unsupported_call"],
  [meeting + "\na = b\nb = a", {}, "cycle"],
  [budget, { $history: [41] }, "invalid_value"],
  [budget, { $window: "96" }, "invalid_value"],
  [budget, { $missing: "1" }, "unknown_binding"],
  [budget.replace("status, form", "status, true ? form : budget"), {}, "unsupported_binding"],
  [budget.replace("@ToAssistant(draft)", '@ToAssistant(draft, "hidden")'), {}, "unsupported_action"],
  ['root = Card([FollowUpBlock([FollowUpItem("send")])])', {}, "unsupported_action"],
  ['root = Card([TextContent(v12)])\nv0 = "x"\n' + expand, {}, "limit"],
  [meeting + '\nunused = Query("data")', {}, "unsupported_call"],
  [meeting + '\n$constructor = "x"', {}, "reserved_name"],
  [meeting + "\nchart = Card([])", {}, "duplicate_declaration"],
  [budget.replace('Select("window",', 'Input("window",'), {}, "unsupported_control"],
  [budget.replace("$history = [16]", "$history = [13]"), { $history: [40] }, "invalid_value"],
  [meeting.replace("[15, 30, 45]", "[15, 30]"), {}, "invalid_component"],
  [meeting.replace("[15, 30, 45]", "[15, null, 45]"), {}, "invalid_argument"],
  ['root = Card([ImageBlock("javascript:alert(1)")])', {}, "unsupported_url"],
]) {
  const response = await evaluate(source, inputs);
  assert.equal(response.ok, false);
  assert.equal(response.code, code, JSON.stringify(response));
}
console.log(
  "OpenUI examples passed: JSON responses, arithmetic, slider ticks, Chat projections, chart limits and rejection paths.",
);
