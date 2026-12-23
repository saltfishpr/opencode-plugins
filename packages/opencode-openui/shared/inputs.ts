import { isFiniteNumber, isRecord, isString } from "./guards";
import { PROTOCOL_LIMITS, RENDER_LIMITS } from "./limits";

export type EditableTableRow = { id: string; values: (string | number)[] };
export type InputValue =
  | string
  | number[]
  | string[]
  | Record<string, boolean>
  | { start: string; end: string }
  | EditableTableRow[]
  | boolean;
export type OpenUIInputs = Record<string, InputValue>;

export function fieldBinding(formName: string, name: string): string {
  return `field:${encodeURIComponent(formName)}/${encodeURIComponent(name)}`;
}

export const STATE_NAME_PATTERN = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
export function isBindingName(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4615) return false;
  if (STATE_NAME_PATTERN.test(value)) return value.length <= 256;
  if (!value.startsWith("field:")) return false;
  const parts = value.slice(6).split("/");
  if (parts.length !== 2 || !parts[1]) return false;
  try {
    const form = decodeURIComponent(parts[0]!),
      name = decodeURIComponent(parts[1]);
    return form.length <= 256 && name.length <= 256 && fieldBinding(form, name) === value;
  } catch {
    return false;
  }
}

export function utf8Length(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const n = ch.codePointAt(0)!;
    bytes += n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export function isInputValue(v: unknown): v is InputValue {
  if (isString(v) || typeof v === "boolean") return true;
  if (Array.isArray(v)) {
    if (!v.length) return true;
    if (typeof v[0] === "number") return v.length <= 8 && v.every(isFiniteNumber);
    if (typeof v[0] === "string") return v.length <= RENDER_LIMITS.optionsPerField && v.every((s) => isString(s, 512));
    return (
      v.length <= RENDER_LIMITS.tableRows &&
      v.every(
        (r) =>
          isRecord(r) &&
          Object.keys(r).length === 2 &&
          isString(r.id, 256) &&
          Array.isArray(r.values) &&
          r.values.length <= RENDER_LIMITS.tableColumns &&
          r.values.every((c) => isString(c) || isFiniteNumber(c)),
      )
    );
  }
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 2 && isString(v.start, 128) && isString(v.end, 128)) return true;
  return (
    keys.length <= RENDER_LIMITS.optionsPerField &&
    keys.every(
      (k) =>
        k.length > 0 && k.length <= 256 && !(k in Object.prototype) && k !== "prototype" && typeof v[k] === "boolean",
    )
  );
}

export function isValidInputs(v: unknown): v is OpenUIInputs {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  return (
    keys.length <= RENDER_LIMITS.bindings &&
    keys.every((k) => isBindingName(k) && isInputValue(v[k])) &&
    utf8Length(JSON.stringify(v)) <= PROTOCOL_LIMITS.inputBytes
  );
}
