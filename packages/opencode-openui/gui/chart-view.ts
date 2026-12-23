import ui from "@opencode/ui";

import type { ChartSpec } from "../shared/chart";
import type { Tone } from "../shared/inline";
import { RENDER_LIMITS } from "../shared/limits";
import { toneColor } from "./card-parts";
import type { CardViewContext } from "./card-views";
import english from "./locales/en.json";

type ChartContext = Pick<CardViewContext, "view" | "state" | "current" | "redraw" | "t">;

type ChartKey = Extract<keyof typeof english, `chart.${string}`>;
type Message = ChartKey extends `chart.${infer Name}` ? Name : never;

const pageSize = 24;
const revisions = new WeakMap<ChartSpec, number>();
let revision = 0;
const drawnPoints = new WeakMap<ChartContext, number>();

export function chartView(chart: ChartSpec, key: string, ctx?: ChartContext): UiNode {
  const t = (name: Message) => {
    const id = `chart.${name}` as const;
    const result = ctx?.t(id);
    return result && result !== id ? result : english[id];
  };
  const count =
    "slices" in chart
      ? chart.slices.length
      : chart.type === "scatter"
        ? chart.series.reduce((n, s) => n + s.points.length, 0)
        : chart.labels.length * chart.series.length;
  const cost = Math.max(1, count);
  const used = ctx && (drawnPoints.get(ctx) ?? 0);
  const overBudget = used !== undefined && used + cost > RENDER_LIMITS.chartPoints * 4;
  if (ctx && !overBudget) drawnPoints.set(ctx, (used ?? 0) + cost);
  const pageKey = `${key}/data`;
  const pages = Math.ceil(count / pageSize);
  const saved = ctx?.state.choices.get(pageKey);
  const page = typeof saved === "number" && Number.isInteger(saved) ? Math.min(pages, Math.max(0, saved)) : 0;
  function setPage(next: number) {
    if (!ctx?.current()) return;
    ctx.state.choices.set(pageKey, next);
    ctx.redraw();
  }
  const plotView = () => (overBudget ? ui.text(t("budget"), { role: "status" }) : plot(chart, key, t));
  let drawing: UiNode;
  if (ctx) {
    let id = revisions.get(chart);
    if (id === undefined) revisions.set(chart, (id = ++revision));
    drawing = ctx.view.Memo(`${key}/plot`, `${id}/${ctx.view.dark}/${overBudget}/${t("empty")}`, plotView)!;
  } else drawing = plotView();

  const body: UiNode[] = [];
  const label = (text: string) => ui.text(text, { size: 12, color: "text-weak", selectable: true });
  if ("yLabel" in chart && chart.yLabel) body.push(label(`Y · ${chart.yLabel}`));
  body.push(drawing);
  if ("xLabel" in chart && chart.xLabel) body.push(ui.row({ justify: "center" }, [label(`X · ${chart.xLabel}`)]));
  if ("trimmed" in chart && chart.trimmed) body.push(label(`${t("trimmed")}: ${chart.trimmed}`));

  const value = (n: number | null) => (n === null ? t("missing") : String(n));
  function legend(i: number, name: string, detail?: string, tone?: Tone) {
    return ui.rich(
      [{ text: "● ", color: color(i, tone) }, { text: name, bold: true }, ...(detail ? [{ text: `: ${detail}` }] : [])],
      { size: 12, selectable: true },
    );
  }
  const short = !ctx || count <= pageSize;
  if ("slices" in chart) {
    const first = page > 0 ? (page - 1) * pageSize : 0;
    const last = short ? chart.slices.length : first + pageSize;
    for (let i = first; i < Math.min(last, chart.slices.length); i++) {
      const s = chart.slices[i]!;
      body.push(legend(i, s.label, value(s.value), s.tone));
    }
  } else if (chart.type === "scatter") {
    chart.series.forEach((s, i) =>
      body.push(
        legend(
          i,
          s.name,
          short
            ? s.points
                .map((p) => `${p.label ? `${p.label} ` : ""}(${p.x}, ${p.y}${p.z !== undefined ? `, ${p.z}` : ""})`)
                .join(" · ")
            : undefined,
        ),
      ),
    );
  } else {
    chart.series.forEach((s, i) =>
      body.push(
        legend(
          i,
          s.name,
          short ? chart.labels.map((l, j) => `${l} ${value(s.values[j] ?? null)}`).join(" · ") : undefined,
        ),
      ),
    );
    if (!chart.series.length && chart.labels.length) body.push(label(chart.labels.join(" · ")));
  }

  if (ctx && pages) {
    const contents: UiNode[] = [];
    if (page > 0) {
      const start = (page - 1) * pageSize,
        end = Math.min(count, start + pageSize);
      const rows: Record<string, string>[] = [];
      let columns: UiTableColumn[];
      if ("slices" in chart) {
        columns = [
          { key: "category", title: t("category") },
          { key: "value", title: t("value") },
        ];
        for (const s of chart.slices.slice(start, end)) rows.push({ category: s.label, value: value(s.value) });
      } else if (chart.type === "scatter") {
        columns = [
          { key: "series", title: t("series") },
          { key: "x", title: chart.xLabel || "X" },
          { key: "y", title: chart.yLabel || "Y" },
          { key: "z", title: "Z" },
        ];
        let offset = 0;
        for (const s of chart.series) {
          const first = Math.max(0, start - offset),
            last = Math.min(s.points.length, end - offset);
          for (let j = first; j < last; j++) {
            const p = s.points[j]!;
            rows.push({
              series: p.label ? `${s.name} · ${p.label}` : s.name,
              x: String(p.x),
              y: String(p.y),
              z: value(p.z ?? null),
            });
          }
          offset += s.points.length;
          if (offset >= end) break;
        }
      } else {
        columns = [
          { key: "series", title: t("series") },
          { key: "category", title: t("category") },
          { key: "value", title: t("value") },
        ];
        for (let n = start; n < end; n++) {
          const s = chart.series[Math.floor(n / chart.labels.length)]!,
            j = n % chart.labels.length;
          rows.push({ series: s.name, category: chart.labels[j]!, value: value(s.values[j] ?? null) });
        }
      }
      contents.push(ui.table({ key: `${pageKey}/${page}`, columns, rows }));
      if (pages > 1)
        contents.push(
          ui.row({ gap: 6, align: "center" }, [
            ui.iconButton({
              icon: "chevron-left",
              label: t("previous"),
              disabled: page === 1,
              onPress: ctx.view.Handler(() => setPage(Math.max(1, page - 1))),
            }),
            ui.text(`${page} / ${pages}`, { role: "status" }),
            ui.iconButton({
              icon: "chevron-right",
              label: t("next"),
              disabled: page === pages,
              onPress: ctx.view.Handler(() => setPage(Math.min(pages, page + 1))),
            }),
          ]),
        );
    }
    body.push(
      ui.collapsible(
        { key: pageKey, title: t("data"), open: page > 0, onToggle: ctx.view.Handler((e) => setPage(e.open ? 1 : 0)) },
        contents,
      ),
    );
  }
  return ui.col({ minW: 0, gap: 6 }, body);
}

type XY = [number, number];
type Bars = Extract<ChartSpec, { type: "bar" | "horizontalBar" }>;

const palette = [
  "avatar-blue",
  "avatar-orange",
  "avatar-purple",
  "avatar-green",
  "avatar-pink",
  "avatar-cyan",
  "avatar-yellow",
  "avatar-red",
] as const;
const color = (i: number, tone?: Tone) => (tone ? toneColor[tone] : palette[i % palette.length]!);
const width = 240;

function plot(chart: ChartSpec, key: string, message: (name: Message) => string): UiNode {
  const shapes: CanvasOp[] = [],
    areas: CanvasOp[] = [];
  const semi = chart.type === "pie" && chart.appearance === "semiCircular";
  const height = ("height" in chart && chart.height) || (chart.type === "stackedBar" ? 26 : semi ? 88 : 160);
  function status(name: Message) {
    return ui.text(message(name), { role: "status", selectable: true, color: "text-weak" });
  }
  if ("slices" in chart) {
    if (!chart.slices.some((s) => s.value !== null)) return status("empty");
    const peak = Math.max(0, ...chart.slices.map((s) => s.value ?? 0));
    if (!peak || chart.slices.some((s) => s.value !== null && s.value < 0)) return status("noProportion");
    const total = chart.slices.reduce((sum, s) => sum + (s.value ?? 0) / peak, 0);
    const sweep = semi ? Math.PI : Math.PI * 2;
    let start = 0;
    chart.slices.forEach((s, i) => {
      if (!s.value) return;
      const ratio = s.value / peak,
        fraction = ratio / total,
        fill = color(i, s.tone);
      if (chart.type === "stackedBar")
        shapes.push({ kind: "rect", rect: [start * width, 3, fraction * width, 20], fill });
      else {
        const radial = chart.type === "radial",
          donut = chart.type === "pie" && chart.variant === "donut";
        const band = 60 / chart.slices.length;
        const angle = (semi ? -Math.PI : -Math.PI / 2) + (radial ? 0 : start * sweep);
        shapes.push({
          kind: "arc",
          center: [width / 2, semi ? height - 8 : height / 2],
          radius: radial ? 72 - (i + 0.5) * band : donut ? 54 : 36,
          startAngle: angle,
          endAngle: angle + sweep * (radial ? ratio : fraction),
          cap: "butt",
          stroke: fill,
          strokeWidth: radial ? band * 0.85 : donut ? 36 : 72,
        });
      }
      start += fraction;
    });
  } else if (chart.type === "scatter") {
    const points = chart.series.flatMap((s) => s.points);
    if (!points.length) return status("empty");
    const xs = points.map((p) => p.x),
      ys = points.map((p) => p.y),
      zs = points.flatMap((p) => (p.z === undefined ? [] : [p.z]));
    const xmin = Math.min(...xs),
      xmax = Math.max(...xs),
      ymin = Math.min(...ys),
      ymax = Math.max(...ys),
      zmin = Math.min(...zs),
      zmax = Math.max(...zs);
    chart.series.forEach((s, i) =>
      s.points.forEach((p) =>
        shapes.push({
          kind: "circle",
          center: [10 + (width - 20) * scale(p.x, xmin, xmax), height - 10 - (height - 20) * scale(p.y, ymin, ymax)],
          radius: p.z === undefined ? 2.5 : Math.sqrt(4 + 96 * scale(p.z, zmin, zmax)),
          fill: color(i),
        }),
      ),
    );
  } else {
    const values = chart.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
    if (!values.length) return status("empty");
    const lo = Math.min(0, ...values),
      hi = Math.max(0, ...values);
    const bar = chart.type === "bar" || chart.type === "horizontalBar";
    // Native charts consume f32, at most 16 series and 2000 values per series, and bars use only series[0].
    if (
      ((bar && chart.series.length === 1 && lo >= 0) ||
        (chart.type === "line" && (chart.variant ?? "linear") === "linear" && chart.labels.length > 1)) &&
      values.length === chart.labels.length * chart.series.length &&
      chart.series.length <= 16 &&
      chart.labels.length <= 2_000 &&
      hi > lo &&
      values.every((v) => v === 0 || (Math.abs(v) >= 1e-6 && Math.abs(v) <= 1e30))
    ) {
      return ui.chart({
        key,
        kind: bar ? "bar" : "line",
        height,
        labels: chart.labels,
        horizontal: chart.type === "horizontalBar",
        range: [lo, hi],
        series: chart.series.map((s, i) => ({ name: s.name, color: color(i), values: s.values as number[] })),
      });
    }
    if (bar) shapes.push(...bars(chart, Math.max(-lo, hi), height));
    else {
      const count = chart.labels.length,
        radar = chart.type === "radar";
      const y = (v: number) => height - 8 - (height - 16) * scale(v, lo, hi);
      const polar = (j: number, r: number): XY => [
        width / 2 + r * Math.sin((j * 2 * Math.PI) / count),
        height / 2 - r * Math.cos((j * 2 * Math.PI) / count),
      ];
      if (radar)
        chart.labels.forEach((_, j) =>
          shapes.push({ kind: "line", from: [width / 2, height / 2], to: polar(j, 72), color: "border-base" }),
        );
      chart.series.forEach((s, i) => {
        const ink = color(i),
          gap = radar ? s.values.indexOf(null) : -1;
        let run: XY[] = [];
        function flush() {
          if (run.length === 1) shapes.push({ kind: "circle", center: run[0]!, radius: 2, fill: ink });
          else if (run.length > 1) {
            const points = radar
              ? run
              : interpolate(
                  run,
                  chart.type === "line" || chart.type === "area" ? (chart.variant ?? "linear") : "linear",
                );
            shapes.push({
              kind: "polyline",
              points,
              width: 2,
              color: ink,
              closed: radar && gap === -1 && points.length > 2,
            });
            if (chart.type === "area")
              areas.push({
                kind: "polygon",
                fill: ink,
                points: [[points[0]![0], y(0)], ...points, [points[points.length - 1]![0], y(0)]],
              });
          }
          run = [];
        }
        for (let n = 0; n < count; n++) {
          const j = (gap + 1 + n) % count,
            v = s.values[j];
          if (v == null) flush();
          else
            run.push(
              radar
                ? polar(j, hi === lo ? 0 : 72 * scale(v, lo, hi))
                : [8 + (width - 16) * scale(j, 0, count - 1), y(v)],
            );
        }
        flush();
      });
    }
  }
  return ui.box({ w: "full", h: height, clip: true }, [
    ...canvasLayers(areas, height, 0.25),
    ...canvasLayers(shapes, height, 1),
  ]);
}

function bars(chart: Bars, magnitude: number, height: number): CanvasOp[] {
  const horizontal = chart.type === "horizontalBar";
  const groups = new Map(Object.entries(chart.type === "bar" ? (chart.stackGroups ?? {}) : {}));
  const slots = new Map<string | number, number[]>();
  chart.series.forEach((s, i) => {
    const slot = chart.variant === "stacked" ? 0 : (groups.get(s.name) ?? i);
    const current = slots.get(slot);
    if (current) current.push(i);
    else slots.set(slot, [i]);
  });
  const segments: { index: number; row: number; slot: number; from: number; to: number }[] = [];
  let low = 0,
    high = 0;
  chart.labels.forEach((_, row) => {
    let slot = 0;
    for (const members of slots.values()) {
      let positive = 0,
        negative = 0;
      for (const index of members) {
        const value = chart.series[index]!.values[row];
        if (value == null || value === 0) continue;
        // Accumulate fractions of the largest magnitude so MAX_VALUE + MAX_VALUE is drawable.
        const from = value > 0 ? positive : negative;
        const to = from + value / magnitude;
        if (value > 0) positive = to;
        else negative = to;
        segments.push({ index, row, slot, from, to });
      }
      high = Math.max(high, positive);
      low = Math.min(low, negative);
      slot++;
    }
  });
  const band = ((horizontal ? height : width) - 16) / chart.labels.length;
  const thickness = (band * 0.8) / slots.size;
  const coordinate = (v: number) =>
    horizontal ? 8 + (width - 16) * scale(v, low, high) : height - 8 - (height - 16) * scale(v, low, high);
  const zero = coordinate(0);
  return [
    {
      kind: "line",
      from: horizontal ? [zero, 8] : [8, zero],
      to: horizontal ? [zero, height - 8] : [width - 8, zero],
      color: "border-base",
    },
    ...segments.map(({ index, row, slot, from, to }): CanvasOp => {
      const a = coordinate(from),
        b = coordinate(to);
      const start = Math.min(a, b),
        length = Math.abs(a - b);
      const category = 8 + (row + 0.1) * band + slot * thickness;
      return {
        kind: "rect",
        rect: horizontal ? [start, category, length, thickness] : [category, start, thickness, length],
        fill: color(index),
      };
    }),
  ];
}

function interpolate(points: XY[], variant: "linear" | "natural" | "step"): XY[] {
  if (variant === "linear" || points.length < 2) return points;
  const out: XY[] = [points[0]!];
  if (variant === "step") {
    for (let i = 1; i < points.length; i++) {
      const [x0, y0] = points[i - 1]!,
        [x1, y1] = points[i]!;
      const mid = (x0 + x1) / 2;
      out.push([mid, y0], [mid, y1], [x1, y1]);
    }
    return out;
  }
  if (points.length === 2) return points;
  // Equal category spacing gives a tridiagonal system with diagonal 4, neighbors 1,
  // and zero second derivatives at both ends of each continuous run.
  const second = Array<number>(points.length).fill(0);
  const upper = Array<number>(points.length).fill(0);
  for (let i = 1; i < points.length - 1; i++) {
    const pivot = 4 - upper[i - 1]!;
    upper[i] = 1 / pivot;
    second[i] = (6 * (points[i - 1]![1] - 2 * points[i]![1] + points[i + 1]![1]) - second[i - 1]!) / pivot;
  }
  for (let i = points.length - 2; i > 0; i--) second[i] = second[i]! - upper[i]! * second[i + 1]!;
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1]!,
      [x1, y1] = points[i]!;
    const subdivisions = Math.min(24, Math.max(2, Math.ceil((x1 - x0) / 4)));
    for (let j = 1; j < subdivisions; j++) {
      const b = j / subdivisions,
        a = 1 - b;
      const y = a * y0 + b * y1 + ((a ** 3 - a) * second[i - 1]! + (b ** 3 - b) * second[i]!) / 6;
      out.push([x0 + b * (x1 - x0), y]);
    }
    out.push(points[i]!);
  }
  return out;
}

function scale(v: number, lo: number, hi: number) {
  if (lo === hi) return 0.5;
  if (Number.isFinite(hi - lo)) return (v - lo) / (hi - lo);
  return (v / 2 - lo / 2) / (hi / 2 - lo / 2);
}

function canvasLayers(shapes: CanvasOp[], height: number, opacity: number): UiNode[] {
  const layers: UiNode[] = [];
  let batch: CanvasOp[] = [],
    cost = 0;
  function flush() {
    if (batch.length)
      layers.push(
        ui.canvas({
          role: "none",
          pin: { left: 0, right: 0, top: 0 },
          w: "full",
          h: height,
          viewBox: [width, height],
          shapes: batch,
          opacity,
        }),
      );
    batch = [];
    cost = 0;
  }
  for (const shape of shapes) {
    const units =
      shape.points?.length ?? (shape.kind === "circle" || shape.kind === "arc" ? 32 : shape.kind === "line" ? 2 : 4);
    // Desktop stops reading a canvas at either cap; preserve paint order in pinned layers.
    if (cost + units > 16_384 || batch.length === 2_048) flush();
    cost += units;
    batch.push(shape);
  }
  flush();
  return layers;
}
