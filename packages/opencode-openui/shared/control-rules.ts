import type { ControlNode, ControlRules } from "./controls";
import { isFiniteNumber, isInteger, isRecord } from "./guards";
import { RENDER_LIMITS } from "./limits";
import { isWebUrl } from "./url";

export function isISODate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4)),
    month = Number(value.slice(5, 7)),
    day = Number(value.slice(8));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const last = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return year > 0 && last !== undefined && day >= 1 && day <= last;
}

function safePattern(pattern: string): RegExp | undefined {
  if (pattern.length > RENDER_LIMITS.patternChars || /\\(?:[1-9]|k<)/.test(pattern)) return;
  // Ignore escaped punctuation and character classes when checking group syntax.
  const syntax = pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, "_");
  if (/\(\?(?!:)|\)(?:[*+?]|\{)/.test(syntax)) return;
  try {
    return new RegExp(pattern, "u");
  } catch {
    return;
  }
}

export function isControlRules(value: unknown): value is ControlRules {
  if (!isRecord(value)) return false;
  for (const [key, setting] of Object.entries(value)) {
    switch (key) {
      case "required":
      case "email":
      case "url":
      case "numeric":
        if (typeof setting !== "boolean") return false;
        break;
      case "min":
      case "max":
        if (!isFiniteNumber(setting)) return false;
        break;
      case "minLength":
      case "maxLength":
        if (!isInteger(setting)) return false;
        break;
      case "pattern":
        if (typeof setting !== "string" || !safePattern(setting)) return false;
        break;
      default:
        return false;
    }
  }
  const r = value as ControlRules;
  return (
    !(r.min !== undefined && r.max !== undefined && r.min > r.max) &&
    !(r.minLength !== undefined && r.maxLength !== undefined && r.minLength > r.maxLength)
  );
}

export function rulesApplyTo(r: ControlRules, c: ControlNode): boolean {
  const choices = c.kind === "chips" || c.kind === "optionCards";
  const text =
    c.kind === "input" ||
    c.kind === "textarea" ||
    c.kind === "select" ||
    c.kind === "radioGroup" ||
    (c.kind === "datePicker" && c.mode !== "range") ||
    (choices && !c.multiple);
  return (
    (!(r.email || r.url || r.pattern !== undefined) || text) &&
    (!(r.numeric || r.min !== undefined || r.max !== undefined) || text || c.kind === "slider") &&
    (!(r.minLength !== undefined || r.maxLength !== undefined) || text || choices)
  );
}

export function validateRules(rules: ControlRules | undefined, value: unknown): string | undefined {
  if (!rules) return;
  let empty = value == null || value === "";
  if (Array.isArray(value)) empty = value.length === 0;
  else if (value && typeof value === "object") {
    empty =
      "start" in value && typeof value.start === "string"
        ? !value.start || !("end" in value && value.end)
        : !Object.values(value).some((v) => v === true);
  }
  if (empty) return rules.required ? "required" : undefined;
  if (rules.email && (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) return "email";
  if (rules.url && !isWebUrl(value)) return "url";
  if (rules.numeric || rules.min !== undefined || rules.max !== undefined) {
    const numbers = (Array.isArray(value) ? value : [value]).map((v) =>
      typeof v === "number"
        ? v
        : typeof v === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v)
          ? Number(v)
          : NaN,
    );
    const { min, max } = rules;
    if (!numbers.every(Number.isFinite)) return "numeric";
    if (min !== undefined && numbers.some((n) => n < min)) return "min";
    if (max !== undefined && numbers.some((n) => n > max)) return "max";
  }
  if (rules.minLength !== undefined || rules.maxLength !== undefined) {
    const length = typeof value === "string" ? [...value].length : Array.isArray(value) ? value.length : undefined;
    if (rules.minLength !== undefined && (length === undefined || length < rules.minLength)) return "minLength";
    if (rules.maxLength !== undefined && (length === undefined || length > rules.maxLength)) return "maxLength";
  }
  if (rules.pattern !== undefined && (typeof value !== "string" || !safePattern(rules.pattern)?.test(value)))
    return "pattern";
}

// Desktop slider events widen an f32 to f64. Only that exact representation of a legal tick may be snapped.
export function sliderTick(value: number, min: number, max: number, step: number): number | undefined {
  const steps = (value - min) / step,
    tick = Math.round(steps);
  if (!Number.isSafeInteger(tick) || tick < 0) return;
  const tolerance = Math.min(1e-8, Number.EPSILON * Math.max(1, Math.abs(steps)) * 4);
  if (value >= min && value <= max && Math.abs(steps - tick) <= tolerance) return value;
  const canonical = Math.abs((max - min) / step - tick) <= tolerance ? max : min + tick * step;
  return canonical <= max && Math.fround(canonical) === value ? canonical : undefined;
}

const unique = (strings: string[]) => new Set(strings).size === strings.length;

export function validControlConfig(c: ControlNode): boolean {
  switch (c.kind) {
    case "slider":
      return c.min < c.max && c.step > 0 && Number.isSafeInteger(Math.floor((c.max - c.min) / c.step));
    case "select":
      return unique(c.options.map((o) => o.value));
    case "radioGroup":
    case "chips":
    case "optionCards":
      return unique(c.items.map((i) => i.value));
    case "checkboxGroup":
    case "switchGroup":
      return (
        unique(c.items.map((i) => i.name)) &&
        c.items.every((i) => i.name && !(i.name in Object.prototype) && i.name !== "prototype")
      );
    case "editableTable":
      return (
        unique(c.columns.map((col) => col.key)) &&
        c.columns.every(
          (col) =>
            col.key &&
            (col.type === "select"
              ? col.options !== undefined && unique(col.options.map((o) => o.value))
              : col.options === undefined),
        ) &&
        unique(c.rows.map((row) => row.id)) &&
        c.rows.every(
          (row) =>
            row.id &&
            row.values.length === c.columns.length &&
            row.values.every((v, i) => typeof v === (c.columns[i]!.type === "number" ? "number" : "string")),
        )
      );
    default:
      return true;
  }
}

export function inControlDomain(c: ControlNode): boolean {
  switch (c.kind) {
    case "slider":
      return c.value.every(
        (v, i) => (i === 0 || v >= c.value[i - 1]!) && sliderTick(v, c.min, c.max, c.step) !== undefined,
      );
    case "select":
      return c.value === undefined || c.options.some((o) => o.value === c.value);
    case "radioGroup":
      return c.value === undefined || c.items.some((o) => o.value === c.value);
    case "checkboxGroup":
    case "switchGroup": {
      const names = new Set(c.items.map((i) => i.name));
      return Object.keys(c.value ?? {}).every((key) => names.has(key));
    }
    case "chips":
    case "optionCards": {
      const enabled = new Set(c.items.filter((i) => !i.disabled).map((i) => i.value));
      const values = c.value === undefined ? [] : typeof c.value === "string" ? [c.value] : c.value;
      return unique(values) && values.every((v) => enabled.has(v));
    }
    case "datePicker": {
      const date = c.value;
      if (date === undefined) return true;
      if (typeof date === "string") return date === "" || isISODate(date);
      return (!date.start && !date.end) || (isISODate(date.start) && isISODate(date.end) && date.start <= date.end);
    }
    case "editableTable":
      return c.rows.every((row) =>
        c.columns.every((col, i) => {
          const v = row.values[i];
          switch (col.type) {
            case "select":
              return col.options?.some((o) => o.value === v);
            case "date":
              return isISODate(v);
            case "url":
              return isWebUrl(v);
            default:
              return true;
          }
        }),
      );
    default:
      return true;
  }
}
