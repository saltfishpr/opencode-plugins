import type { ElementNode } from "@openuidev/lang-core";

import { isChartSpec, type ChartSpec } from "../shared/chart";
import { isRecord } from "../shared/guards";
import { RENDER_LIMITS } from "../shared/limits";
import { array, choice, element, invalid, number, optional, optionalFields, text } from "./project-parts";

export function projectChart({ typeName, props: p }: ElementNode): ChartSpec {
  let remaining: number = RENDER_LIMITS.chartPoints;
  function spend(count: number) {
    remaining -= count;
    if (remaining < 0) invalid("Too many chart points", "limit");
  }
  function datasets(value: unknown) {
    const items = array(value);
    if (items.length > RENDER_LIMITS.chartSeries) invalid("Too many chart series", "limit");
    return items;
  }
  const axes = optionalFields({ xLabel: optional(p.xLabel), yLabel: optional(p.yLabel) });
  let height: number | undefined;
  if (p.height != null) {
    const requested = number(p.height);
    if (requested <= 0) invalid("Chart height must be positive");
    height = Math.min(640, Math.max(96, requested));
  }
  let result: ChartSpec;
  if (typeName === "ScatterChart") {
    const series = datasets(p.datasets).map((s) => {
      const { name, points } = element(s, "ScatterSeries").props;
      const raw = array(points);
      spend(raw.length);
      return {
        name: text(name),
        points: raw.map((point) => {
          const { x, y, z } = element(point, "Point").props;
          return { x: number(x), y: number(y), ...(z != null && { z: number(z) }) };
        }),
      };
    });
    result = { type: "scatter", series, ...axes };
  } else {
    const rawLabels = array(p.labels);
    if (rawLabels.length > RENDER_LIMITS.chartPoints) invalid("Too many chart labels", "limit");
    let trimmed = 0;
    function align(raw: unknown[]) {
      spend(Math.max(rawLabels.length, raw.length));
      trimmed += Math.max(0, raw.length - rawLabels.length);
      const values = raw.map((v) => (v === null ? null : number(v)));
      return rawLabels.map((_, i) => values[i] ?? null);
    }
    if (typeName === "PieChart" || typeName === "RadialChart" || typeName === "SingleStackedBarChart") {
      const slices =
        p.values == null
          ? rawLabels.map((s) => {
              const { category, value } = element(s, "Slice").props;
              return { label: text(category), value: number(value) };
            })
          : align(array(p.values)).map((value, i) => ({ label: text(rawLabels[i]), value }));
      const data = { slices, ...(trimmed > 0 && { trimmed }) };
      result =
        typeName === "PieChart"
          ? {
              type: "pie",
              ...data,
              ...optionalFields({
                variant: choice(p.variant, "pie", "donut"),
                appearance: choice(p.appearance, "circular", "semiCircular"),
              }),
            }
          : { type: typeName === "RadialChart" ? "radial" : "stackedBar", ...data };
    } else {
      const labels = rawLabels.map(text);
      const series = datasets(p.series).map((s) => {
        const { category, values } = element(s, "Series").props;
        return { name: text(category), values: align(array(values)) };
      });
      const data = { labels, series, ...(trimmed > 0 && { trimmed }) };
      if (typeName === "RadarChart") result = { type: "radar", ...data };
      else if (typeName === "AreaChart" || typeName === "LineChart") {
        result = {
          type: typeName === "AreaChart" ? "area" : "line",
          ...data,
          ...axes,
          ...optionalFields({ height, variant: choice(p.variant, "linear", "step", "natural") }),
        };
      } else {
        const variant = optionalFields({ variant: choice(p.variant, "grouped", "stacked") });
        if (typeName === "HorizontalBarChart") result = { type: "horizontalBar", ...data, ...axes, ...variant };
        else if (typeName === "BarChart") {
          const groups = p.stackGroups;
          if (groups != null && (!isRecord(groups) || Object.keys(groups).length > series.length))
            invalid("Invalid stackGroups");
          const stackGroups =
            groups == null ? undefined : Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, text(v)]));
          result = { type: "bar", ...data, ...axes, ...variant, ...optionalFields({ height, stackGroups }) };
        } else return invalid(`Unknown chart ${typeName}`);
      }
    }
  }
  if (!isChartSpec(result)) invalid("Invalid chart labels, options or stackGroups (expected unambiguous series names)");
  return result;
}
