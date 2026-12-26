import { RENDER_LIMITS } from "./limits";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function isSafeKey(key: string): boolean {
  return !(key in Object.prototype) && key !== "prototype";
}

export function isString(value: unknown, max: number = RENDER_LIMITS.textChars): value is string {
  return typeof value === "string" && value.length <= max;
}

export function isOptionalString(value: unknown, max: number = RENDER_LIMITS.textChars): value is string | undefined {
  return value === undefined || isString(value, max);
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

export function isArrayOf<T>(
  value: unknown,
  max: number,
  check: (item: unknown, index: number) => item is T,
): value is T[] {
  return Array.isArray(value) && value.length <= max && value.every(check);
}
