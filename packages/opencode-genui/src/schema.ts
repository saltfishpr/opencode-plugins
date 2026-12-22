export const GENUI_LANGUAGE = "genui";
export const GENUI_VERSION = 1;
export const GENUI_MAX_SOURCE_LENGTH = 32_000;

const ID_PATTERN = /^[a-z][a-zA-Z0-9_-]*$/;
const TEMPLATE_PATTERN = /\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g;

export type GenuiTone = "success" | "warning" | "danger" | "neutral";

export type GenuiExpr =
  | { readonly op: "field"; readonly id: string }
  | { readonly op: "const"; readonly value: number }
  | {
      readonly op: "sum" | "diff" | "min" | "max";
      readonly args: readonly GenuiExpr[];
    };

export interface GenuiSliderField {
  readonly id: string;
  readonly kind: "slider";
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly value: number;
  readonly unit?: string;
}

export interface GenuiSelectField {
  readonly id: string;
  readonly kind: "select";
  readonly label: string;
  readonly value: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
}

export type GenuiField = GenuiSliderField | GenuiSelectField;

export interface GenuiMetric {
  readonly label: string;
  readonly expr: GenuiExpr;
  readonly unit?: string;
}

export interface GenuiThreshold {
  readonly above: number;
  readonly tone: GenuiTone;
  readonly text: string;
}

export interface GenuiStatus {
  readonly expr: GenuiExpr;
  readonly thresholds: readonly GenuiThreshold[];
  readonly fallback: { readonly tone: GenuiTone; readonly text: string };
}

export interface GenuiDerive {
  readonly metrics?: readonly GenuiMetric[];
  readonly status?: GenuiStatus;
}

export interface GenuiCanvas {
  readonly kind: "rangeBrush";
  readonly bind: string;
  readonly points: readonly number[];
  readonly alt: string;
}

export interface GenuiAction {
  readonly id: "insertDraft";
  readonly label: string;
  readonly template: string;
}

export interface GenuiSpec {
  readonly v: 1;
  readonly id?: string;
  readonly level: "native" | "hybrid";
  readonly title: string;
  readonly summary?: string;
  readonly fields: readonly GenuiField[];
  readonly derive?: GenuiDerive;
  readonly canvas?: GenuiCanvas;
  readonly actions: readonly GenuiAction[];
}

export type GenuiValue = number | string;
export type GenuiValues = Record<string, GenuiValue>;

export type GenuiParseResult =
  { readonly ok: true; readonly spec: GenuiSpec } | { readonly ok: false; readonly error: string };

class SchemaError extends Error {}

function fail(path: string, message: string): never {
  throw new SchemaError(path.length > 0 ? `${path}: ${message}` : message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, "expected an object");
  return value;
}

function requireString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== "string") fail(path, "expected a string");
  if (value.length < min || value.length > max) fail(path, `length must be ${min}..${max}`);
  return value;
}

function optionalString(value: unknown, path: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, path, 1, max);
}

function requireNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "expected a finite number");
  return value;
}

function requireId(value: unknown, path: string): string {
  const id = requireString(value, path, 1, 32);
  if (!ID_PATTERN.test(id)) fail(path, "must start with a lowercase letter and use letters, digits, - or _");
  return id;
}

function requireTone(value: unknown, path: string): GenuiTone {
  if (value === "success" || value === "warning" || value === "danger" || value === "neutral") return value;
  fail(path, "expected success, warning, danger or neutral");
}

function parseExpr(value: unknown, path: string, depth = 0): GenuiExpr {
  if (depth > 8) fail(path, "expression is nested too deeply");
  const object = requireRecord(value, path);
  switch (object.op) {
    case "field":
      return { op: "field", id: requireId(object.id, `${path}.id`) };
    case "const":
      return { op: "const", value: requireNumber(object.value, `${path}.value`) };
    case "sum":
    case "diff":
    case "min":
    case "max": {
      if (!Array.isArray(object.args)) fail(`${path}.args`, "expected an array");
      if (object.args.length < 1 || object.args.length > 8) fail(`${path}.args`, "length must be 1..8");
      return {
        op: object.op,
        args: object.args.map((arg, index) => parseExpr(arg, `${path}.args.${index}`, depth + 1)),
      };
    }
    default:
      fail(`${path}.op`, "expected field, const, sum, diff, min or max");
  }
}

function parseField(value: unknown, path: string): GenuiField {
  const object = requireRecord(value, path);
  const id = requireId(object.id, `${path}.id`);
  const label = requireString(object.label, `${path}.label`, 1, 48);
  if (object.kind === "slider") {
    const min = requireNumber(object.min, `${path}.min`);
    const max = requireNumber(object.max, `${path}.max`);
    if (max <= min) fail(`${path}.max`, "max must be greater than min");
    const valueNumber = requireNumber(object.value, `${path}.value`);
    if (valueNumber < min || valueNumber > max) fail(`${path}.value`, "value must be within min..max");
    let step: number | undefined;
    if (object.step !== undefined) {
      step = requireNumber(object.step, `${path}.step`);
      if (step <= 0) fail(`${path}.step`, "step must be greater than 0");
    }
    const unit = optionalString(object.unit, `${path}.unit`, 8);
    return {
      id,
      kind: "slider",
      label,
      min,
      max,
      ...(step !== undefined ? { step } : {}),
      value: valueNumber,
      ...(unit !== undefined ? { unit } : {}),
    };
  }
  if (object.kind === "select") {
    if (!Array.isArray(object.options)) fail(`${path}.options`, "expected an array");
    if (object.options.length < 1 || object.options.length > 12) fail(`${path}.options`, "length must be 1..12");
    const options = object.options.map((option, index) => {
      const item = requireRecord(option, `${path}.options.${index}`);
      return {
        value: requireString(item.value, `${path}.options.${index}.value`, 1, 48),
        label: requireString(item.label, `${path}.options.${index}.label`, 1, 48),
      };
    });
    return {
      id,
      kind: "select",
      label,
      value: requireString(object.value, `${path}.value`, 1, 48),
      options,
    };
  }
  fail(`${path}.kind`, "expected slider or select");
}

function parseCanvas(value: unknown, fields: Map<string, GenuiField>): GenuiCanvas {
  const object = requireRecord(value, "canvas");
  if (object.kind !== "rangeBrush") fail("canvas.kind", "expected rangeBrush");
  const bind = requireId(object.bind, "canvas.bind");
  const bound = fields.get(bind);
  if (!bound) fail("canvas.bind", `canvas bind references unknown field: ${bind}`);
  if (bound.kind !== "slider") fail("canvas.bind", "canvas bind must reference a slider field");
  if (!Array.isArray(object.points)) fail("canvas.points", "expected an array");
  if (object.points.length < 2 || object.points.length > 64) fail("canvas.points", "length must be 2..64");
  const points = object.points.map((point, index) => requireNumber(point, `canvas.points.${index}`));
  const alt = requireString(object.alt, "canvas.alt", 1, 200);
  return { kind: "rangeBrush", bind, points, alt };
}

function parseDerive(value: unknown, fields: Map<string, GenuiField>): GenuiDerive {
  const object = requireRecord(value, "derive");
  const referenced = new Set<string>();
  const collect = (expr: GenuiExpr) => {
    if (expr.op === "field") referenced.add(expr.id);
    else if (expr.op !== "const") for (const arg of expr.args) collect(arg);
  };
  let metrics: GenuiMetric[] | undefined;
  if (object.metrics !== undefined) {
    if (!Array.isArray(object.metrics)) fail("derive.metrics", "expected an array");
    if (object.metrics.length > 4) fail("derive.metrics", "length must be at most 4");
    metrics = object.metrics.map((metric, index) => {
      const item = requireRecord(metric, `derive.metrics.${index}`);
      const expr = parseExpr(item.expr, `derive.metrics.${index}.expr`);
      collect(expr);
      const unit = optionalString(item.unit, `derive.metrics.${index}.unit`, 8);
      return {
        label: requireString(item.label, `derive.metrics.${index}.label`, 1, 32),
        expr,
        ...(unit !== undefined ? { unit } : {}),
      };
    });
  }
  let status: GenuiStatus | undefined;
  if (object.status !== undefined) {
    const item = requireRecord(object.status, "derive.status");
    const expr = parseExpr(item.expr, "derive.status.expr");
    collect(expr);
    if (!Array.isArray(item.thresholds)) fail("derive.status.thresholds", "expected an array");
    if (item.thresholds.length < 1 || item.thresholds.length > 4) {
      fail("derive.status.thresholds", "length must be 1..4");
    }
    const thresholds = item.thresholds.map((threshold, index) => {
      const entry = requireRecord(threshold, `derive.status.thresholds.${index}`);
      return {
        above: requireNumber(entry.above, `derive.status.thresholds.${index}.above`),
        tone: requireTone(entry.tone, `derive.status.thresholds.${index}.tone`),
        text: requireString(entry.text, `derive.status.thresholds.${index}.text`, 1, 120),
      };
    });
    const fallback = requireRecord(item.fallback, "derive.status.fallback");
    status = {
      expr,
      thresholds,
      fallback: {
        tone: requireTone(fallback.tone, "derive.status.fallback.tone"),
        text: requireString(fallback.text, "derive.status.fallback.text", 1, 120),
      },
    };
  }
  for (const id of referenced) {
    if (!fields.has(id)) fail("derive", `expression references unknown field: ${id}`);
  }
  return {
    ...(metrics !== undefined ? { metrics } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

function parseAction(value: unknown, path: string, fields: Map<string, GenuiField>): GenuiAction {
  const object = requireRecord(value, path);
  if (object.id !== "insertDraft") fail(`${path}.id`, "expected insertDraft");
  const label = requireString(object.label, `${path}.label`, 1, 32);
  const template = requireString(object.template, `${path}.template`, 1, 400);
  for (const match of template.matchAll(TEMPLATE_PATTERN)) {
    const id = match[1];
    if (id !== undefined && !fields.has(id)) {
      fail(`${path}.template`, `template references unknown field: ${id}`);
    }
  }
  return { id: "insertDraft", label, template };
}

function parseSpecValue(raw: unknown): GenuiSpec {
  const object = requireRecord(raw, "");
  if (object.v !== GENUI_VERSION) fail("v", `expected ${GENUI_VERSION}`);
  const id = object.id === undefined ? undefined : requireId(object.id, "id");
  const level = object.level === undefined ? "native" : object.level;
  if (level !== "native" && level !== "hybrid") fail("level", "expected native or hybrid");
  const title = requireString(object.title, "title", 1, 80);
  const summary = optionalString(object.summary, "summary", 240);

  if (object.fields !== undefined && !Array.isArray(object.fields)) fail("fields", "expected an array");
  const rawFields = object.fields ?? [];
  if (rawFields.length > 8) fail("fields", "length must be at most 8");
  const fields: GenuiField[] = [];
  const byId = new Map<string, GenuiField>();
  for (const [index, rawField] of rawFields.entries()) {
    const field = parseField(rawField, `fields.${index}`);
    if (byId.has(field.id)) fail(`fields.${index}.id`, `duplicate field id: ${field.id}`);
    fields.push(field);
    byId.set(field.id, field);
  }

  const derive = object.derive === undefined ? undefined : parseDerive(object.derive, byId);
  const canvas = object.canvas === undefined ? undefined : parseCanvas(object.canvas, byId);

  if (object.actions !== undefined && !Array.isArray(object.actions)) fail("actions", "expected an array");
  const rawActions = object.actions ?? [];
  if (rawActions.length > 3) fail("actions", "length must be at most 3");
  const actions = rawActions.map((action, index) => parseAction(action, `actions.${index}`, byId));

  return {
    v: GENUI_VERSION,
    ...(id !== undefined ? { id } : {}),
    level,
    title,
    ...(summary !== undefined ? { summary } : {}),
    fields,
    ...(derive !== undefined ? { derive } : {}),
    ...(canvas !== undefined ? { canvas } : {}),
    actions,
  };
}

/** Parses the JSON between a ```genui fence. Never throws. */
export function parseGenuiSpec(source: string): GenuiParseResult {
  if (source.length > GENUI_MAX_SOURCE_LENGTH) {
    return { ok: false, error: `source exceeds ${GENUI_MAX_SOURCE_LENGTH} characters` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "invalid JSON" };
  }
  try {
    return { ok: true, spec: parseSpecValue(raw) };
  } catch (error) {
    if (error instanceof SchemaError) return { ok: false, error: error.message };
    return { ok: false, error: error instanceof Error ? error.message : "invalid spec" };
  }
}

export function createInitialValues(spec: GenuiSpec): GenuiValues {
  const values: GenuiValues = {};
  for (const field of spec.fields) values[field.id] = field.value;
  return values;
}

export function normalizeFieldValue(field: GenuiField, value: GenuiValue | undefined): GenuiValue {
  if (field.kind === "select") {
    if (typeof value === "string" && field.options.some((option) => option.value === value)) return value;
    return field.value;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return field.value;
  const step = field.step ?? 1;
  const clamped = Math.min(field.max, Math.max(field.min, value));
  const snapped = Math.round((clamped - field.min) / step) * step + field.min;
  return Math.min(field.max, Math.max(field.min, Number(snapped.toFixed(6))));
}

export function evaluateExpr(expr: GenuiExpr, values: GenuiValues): number {
  switch (expr.op) {
    case "field": {
      const value = values[expr.id];
      return typeof value === "number" && Number.isFinite(value) ? value : 0;
    }
    case "const":
      return expr.value;
    case "sum":
      return expr.args.reduce((total, arg) => total + evaluateExpr(arg, values), 0);
    case "diff": {
      const [first, ...rest] = expr.args;
      const start = first ? evaluateExpr(first, values) : 0;
      return rest.reduce((total, arg) => total - evaluateExpr(arg, values), start);
    }
    case "min": {
      const numbers = expr.args.map((arg) => evaluateExpr(arg, values));
      return numbers.length === 0 ? 0 : Math.min(...numbers);
    }
    case "max": {
      const numbers = expr.args.map((arg) => evaluateExpr(arg, values));
      return numbers.length === 0 ? 0 : Math.max(...numbers);
    }
  }
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2).replace(/\.?0+$/, "");
}

export function formatMetric(value: number, unit?: string): string {
  return `${formatNumber(value)}${unit ?? ""}`;
}

export interface ComputedMetric {
  readonly label: string;
  readonly text: string;
}

export interface ComputedStatus {
  readonly tone: GenuiTone;
  readonly text: string;
}

export function computeDerived(
  spec: GenuiSpec,
  values: GenuiValues,
): { readonly metrics: readonly ComputedMetric[]; readonly status?: ComputedStatus } {
  const metrics = (spec.derive?.metrics ?? []).map((metric) => ({
    label: metric.label,
    text: formatMetric(evaluateExpr(metric.expr, values), metric.unit),
  }));
  let status: ComputedStatus | undefined;
  if (spec.derive?.status) {
    const statusSpec = spec.derive.status;
    const value = evaluateExpr(statusSpec.expr, values);
    const thresholds = [...statusSpec.thresholds].sort((a, b) => b.above - a.above);
    const matched = thresholds.find((threshold) => value > threshold.above);
    status = matched
      ? { tone: matched.tone, text: matched.text }
      : { tone: statusSpec.fallback.tone, text: statusSpec.fallback.text };
  }
  return status ? { metrics, status } : { metrics };
}

export function interpolateTemplate(template: string, spec: GenuiSpec, values: GenuiValues): string {
  return template.replace(TEMPLATE_PATTERN, (_, id: string) => {
    const field = spec.fields.find((candidate) => candidate.id === id);
    const value = values[id];
    if (field?.kind === "slider" && typeof value === "number") return formatNumber(value);
    return typeof value === "string" ? value : "";
  });
}

/** Stable hash for local block state; not a security boundary. */
export function hashString(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
