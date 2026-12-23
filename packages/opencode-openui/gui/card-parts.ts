import ui from "@opencode/ui";

import type { ChartSpec, InlineRun, Tone } from "../shared/display";

export const toneColor = {
  neutral: "text-weak",
  info: "status-info",
  success: "status-success",
  warning: "status-warning",
  error: "status-danger",
} as const;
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

function color(index: number, tone?: Tone): Color {
  return tone ? toneColor[tone] : palette[index % palette.length]!;
}

export function surface(variant?: "plain" | "clear" | "card" | "sunk"): UiBoxProps {
  if (variant !== "card" && variant !== "sunk") return {};
  return { fill: variant === "sunk" ? "bg-weak" : "surface-1", border: "border-weak", radius: 8, pad: 10 };
}

export function image(src: string | undefined, alt: string, size?: number, key?: string): UiNode {
  // Host image sources can also name local/server files. Card media is URL content.
  if (!src || !/^(https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(src))
    return ui.text(alt, key ? { key } : {});
  return ui.image(
    { key, src, label: alt, role: "img", w: size ?? "full", h: size ?? 152, fit: "contain", radius: 4 },
    ui.text(alt),
  );
}

export function tag(label: string, tone?: Tone, key?: string): UiNode {
  return ui.badge({
    key,
    text: label,
    variant: tone === "error" ? "danger" : tone === "info" ? "accent" : tone,
  });
}

export function inline(runs: InlineRun[], tone?: "default" | "muted" | "strong", keyPrefix = "inline"): UiNode {
  const children: UiNode[] = [];
  let segments: UiRichSegment[] = [];
  let part = 0;
  const nextKey = () => `${keyPrefix}/${part++}`;
  function flush() {
    if (!segments.length) return;
    children.push(ui.rich(segments, { key: nextKey(), selectable: true, shrink: true }));
    segments = [];
  }
  for (const run of runs) {
    switch (run.kind) {
      case "text":
        segments.push({
          text: run.text,
          bold: run.bold || tone === "strong",
          strike: run.strike,
          color: run.muted || tone === "muted" ? "text-weak" : "text-base",
        });
        break;
      case "metric":
        segments.push({ text: run.value, bold: true, strike: run.strike });
        if (run.label) segments.push({ text: ` ${run.label}`, color: "text-weak" });
        break;
      case "icon":
        flush();
        children.push(ui.icon(run.name, { key: nextKey(), label: run.label || run.name, size: 15 }));
        if (run.label) segments.push({ text: run.label });
        break;
      case "inlineImage":
        flush();
        children.push(image(run.src, run.alt, run.size === "large" ? 42 : 22, nextKey()));
        break;
      case "tag":
        flush();
        children.push(tag(run.label, run.tone, nextKey()));
        break;
    }
  }
  flush();
  return children.length === 1 ? children[0]! : ui.row({ gap: 4, wrap: true, align: "center" }, children);
}

function scale(value: number, low: number, high: number): number {
  if (low === high) return 0.5;
  if (Number.isFinite(high - low)) return (value - low) / (high - low);
  return (value / 2 - low / 2) / (high / 2 - low / 2);
}

export function chartView(chart: ChartSpec, key: string): UiNode {
  const plots: UiNode[] = [];
  const legend: UiNode[] = [];
  const shapes: CanvasOp[] = [];
  function detail(index: number, name: string, text: string, tone?: Tone) {
    legend.push(
      ui.rich([{ text: "● ", color: color(index, tone) }, { text: name, bold: true }, { text: `: ${text}` }], {
        size: 12,
        selectable: true,
      }),
    );
  }

  if ("slices" in chart) {
    const max = Math.max(0, ...chart.slices.map((s) => s.value));
    const total = max > 0 ? chart.slices.reduce((n, s) => n + s.value / max, 0) : 0;
    const drawable = max > 0 && chart.slices.every((s) => s.value >= 0);
    let start = 0;
    chart.slices.forEach((slice, i) => {
      detail(i, slice.label, String(slice.value), slice.tone);
      if (!drawable || slice.value === 0) return;
      const fill = color(i, slice.tone);
      const fraction = slice.value / max / total;
      if (chart.type === "stackedBar") {
        shapes.push({ kind: "rect", rect: [start * 240, 3, fraction * 240, 20], fill });
      } else {
        const radial = chart.type === "radial";
        const band = 60 / chart.slices.length;
        const a = (radial ? 0 : start) * 2 * Math.PI - Math.PI / 2;
        shapes.push({
          kind: "arc",
          center: [120, 80],
          radius: radial ? 72 - (i + 0.5) * band : 36,
          startAngle: a,
          endAngle: a + 2 * Math.PI * (radial ? slice.value / max : fraction),
          stroke: fill,
          strokeWidth: radial ? band * 0.85 : 72,
        });
      }
      start += fraction;
    });
  } else if (chart.type === "scatter") {
    const points = chart.series.flatMap((s) => s.points);
    const xs = points.map((p) => p.x),
      ys = points.map((p) => p.y);
    const xmin = Math.min(...xs),
      xmax = Math.max(...xs),
      ymin = Math.min(...ys),
      ymax = Math.max(...ys);
    const layers: UiNode[] = [];
    chart.series.forEach((s, i) => {
      detail(i, s.name, s.points.map((p) => `${p.label ? `${p.label} ` : ""}(${p.x}, ${p.y})`).join(" · "));
      layers.push(
        ui.canvas({
          pin: { left: 0, top: 0, right: 0 },
          h: 160,
          w: "full",
          viewBox: [240, 160],
          shapes: s.points.map((p) => ({
            kind: "circle",
            center: [8 + 224 * scale(p.x, xmin, xmax), 152 - 144 * scale(p.y, ymin, ymax)],
            radius: 2.5,
            fill: color(i),
          })),
        }),
      );
    });
    plots.push(ui.box({ w: "full", h: 160 }, layers));
  } else {
    const values = chart.series.flatMap((s) => s.values);
    const low = Math.min(0, ...values),
      high = Math.max(0, ...values);
    const series = chart.series.map((s, i) => ({ ...s, color: color(i) }));
    const range = low === high ? undefined : [low, high];
    series.forEach((s, i) => {
      detail(i, s.name, chart.labels.map((label, j) => `${label} ${s.values[j]}`).join(" · "));
      if (chart.type === "bar" || chart.type === "horizontalBar") {
        // Desktop 2.6.x uses only series[0] for bars. Keep each series on the same scale.
        plots.push(
          ui.chart({
            key: `${key}/${i}`,
            kind: "bar",
            horizontal: chart.type === "horizontalBar",
            labels: chart.labels,
            series: [s],
            range,
            label: s.name,
          }),
        );
      } else if (chart.type === "radar") {
        const points = s.values.map((v, j) => {
          const a = (j * 2 * Math.PI) / chart.labels.length - Math.PI / 2;
          const r = 72 * scale(v, low, high);
          const tip = [120 + Math.cos(a) * 72, 80 + Math.sin(a) * 72];
          if (i === 0) shapes.push({ kind: "line", from: [120, 80], to: tip, color: "border-base" });
          return [120 + Math.cos(a) * r, 80 + Math.sin(a) * r];
        });
        shapes.push({ kind: "polyline", points, closed: true, width: 2, color: s.color });
      } else if (chart.type === "area") {
        const points = s.values.map((v, j) => [
          8 + 224 * scale(j, 0, chart.labels.length - 1),
          152 - 144 * scale(v, low, high),
        ]);
        const baseline = 152 - 144 * scale(0, low, high);
        const area: CanvasOp = {
          kind: "polygon",
          points: [[points[0]![0]!, baseline], ...points, [points[points.length - 1]![0]!, baseline]],
          fill: s.color,
        };
        const trace: CanvasOp =
          points.length === 1
            ? { kind: "circle", center: points[0], radius: 2, fill: s.color }
            : { kind: "polyline", points, width: 2, color: s.color };
        plots.push(
          ui.canvas({
            pin: { left: 0, right: 0, top: 0 },
            w: "full",
            h: 160,
            viewBox: [240, 160],
            opacity: 0.25,
            shapes: [area],
          }),
          ui.canvas({ pin: { left: 0, right: 0, top: 0 }, w: "full", h: 160, viewBox: [240, 160], shapes: [trace] }),
        );
      }
    });
    if (chart.type === "line") plots.push(ui.chart({ key, kind: "line", labels: chart.labels, series, range }));
    if (chart.type === "area") return ui.col({ gap: 6 }, [ui.box({ w: "full", h: 160 }, plots), ...legend]);
  }
  if (shapes.length) {
    const height = chart.type === "stackedBar" ? 26 : 160;
    plots.push(ui.canvas({ w: "full", h: height, viewBox: [240, height], shapes }));
  }
  return ui.col({ gap: 6, minW: 0 }, [...plots, ...legend]);
}
