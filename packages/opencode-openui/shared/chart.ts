import {
  hasOnlyKeys,
  isArrayOf,
  isFiniteNumber,
  isInteger,
  isOneOf,
  isOptionalString,
  isRecord,
  isString,
} from "./guards";
import { isTone, type Tone } from "./inline";
import { RENDER_LIMITS } from "./limits";

type ChartAxes = { xLabel?: string; yLabel?: string };
type CategoryChartBase = { labels: string[]; series: { name: string; values: (number | null)[] }[]; trimmed?: number };

export type BarChartSpec = CategoryChartBase &
  (
    | ({
        type: "bar";
        height?: number;
        variant?: "grouped" | "stacked";
        stackGroups?: Record<string, string>;
      } & ChartAxes)
    | ({ type: "horizontalBar"; variant?: "grouped" | "stacked" } & ChartAxes)
  );

export type ChartSpec =
  | BarChartSpec
  | (CategoryChartBase &
      (
        | ({ type: "line" | "area"; height?: number; variant?: "linear" | "step" | "natural" } & ChartAxes)
        | { type: "radar" }
      ))
  | ({
      type: "scatter";
      series: { name: string; points: { x: number; y: number; z?: number; label?: string }[] }[];
    } & ChartAxes)
  | ({ slices: { label: string; value: number | null; tone?: Tone }[]; trimmed?: number } & (
      | { type: "pie"; variant?: "pie" | "donut"; appearance?: "circular" | "semiCircular" }
      | { type: "radial" | "stackedBar" }
    ));

export function isChartSpec(value: unknown): value is ChartSpec {
  if (!isRecord(value)) return false;
  const { type, labels, series, slices, variant, height, stackGroups, trimmed = 0 } = value;
  const name = (v: unknown): v is string => isString(v, 256);
  const datum = (v: unknown): v is number | null => v === null || isFiniteNumber(v);
  if (!isOptionalString(value.xLabel, 256) || !isOptionalString(value.yLabel, 256)) return false;
  if (height !== undefined && (!isFiniteNumber(height) || height < 96 || height > 640)) return false;
  const limit = RENDER_LIMITS.chartPoints;
  if (!isInteger(trimmed, 0, limit)) return false;

  if (type === "pie" || type === "radial" || type === "stackedBar") {
    const keys = ["type", "slices", "trimmed"];
    if (type === "pie") keys.push("variant", "appearance");
    return (
      hasOnlyKeys(value, keys) &&
      (variant === undefined || isOneOf(variant, ["pie", "donut"])) &&
      (value.appearance === undefined || isOneOf(value.appearance, ["circular", "semiCircular"])) &&
      Array.isArray(slices) &&
      slices.length + trimmed <= limit &&
      slices.every(
        (s) =>
          isRecord(s) &&
          hasOnlyKeys(s, ["label", "value", "tone"]) &&
          name(s.label) &&
          datum(s.value) &&
          (s.tone === undefined || isTone(s.tone)),
      )
    );
  }
  if (!Array.isArray(series) || series.length > RENDER_LIMITS.chartSeries) return false;
  if (type === "scatter") {
    if (!hasOnlyKeys(value, ["type", "series", "xLabel", "yLabel"])) return false;
    let total = 0;
    return series.every((s) => {
      if (!isRecord(s) || !hasOnlyKeys(s, ["name", "points"]) || !name(s.name) || !Array.isArray(s.points))
        return false;
      total += s.points.length;
      return (
        total <= limit &&
        s.points.every(
          (p) =>
            isRecord(p) &&
            hasOnlyKeys(p, ["x", "y", "z", "label"]) &&
            isFiniteNumber(p.x) &&
            isFiniteNumber(p.y) &&
            (p.z === undefined || isFiniteNumber(p.z)) &&
            isOptionalString(p.label, 256),
        )
      );
    });
  }
  const keys = ["type", "labels", "series", "trimmed"];
  if (type === "bar" || type === "horizontalBar") {
    if (variant !== undefined && !isOneOf(variant, ["grouped", "stacked"])) return false;
    keys.push("variant", "xLabel", "yLabel");
    if (type === "bar") keys.push("height", "stackGroups");
  } else if (type === "line" || type === "area") {
    if (variant !== undefined && !isOneOf(variant, ["linear", "step", "natural"])) return false;
    keys.push("variant", "xLabel", "yLabel", "height");
  } else if (type !== "radar") return false;
  if (!hasOnlyKeys(value, keys) || !isArrayOf(labels, limit, name) || labels.length * series.length + trimmed > limit)
    return false;
  if (
    !series.every(
      (s) =>
        isRecord(s) &&
        hasOnlyKeys(s, ["name", "values"]) &&
        name(s.name) &&
        Array.isArray(s.values) &&
        s.values.length === labels.length &&
        s.values.every(datum),
    )
  )
    return false;
  if (stackGroups === undefined) return true;
  const names = new Set(series.map((s) => s.name));
  return (
    names.size === series.length &&
    isRecord(stackGroups) &&
    Object.entries(stackGroups).every(
      ([key, id]) => names.has(key) && !["__proto__", "constructor", "prototype"].includes(key) && name(id),
    )
  );
}
