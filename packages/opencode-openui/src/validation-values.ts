import { evaluate, type ASTNode } from "@openuidev/lang-core";

import type { ActionStep } from "../shared/actions";
import type { Schema } from "./support";

// Tokens represent trusted call sites, never SDK elements or plans reconstructed from JSON.
export class ComponentValue {
  constructor(
    readonly name: string,
    readonly props: Record<string, unknown>,
  ) {}
}
export class ActionValue {
  constructor(readonly steps: ActionStep[]) {}
}
export const unknownItem = Symbol("item in empty @Each");
export const anySlot: Schema = {};
export const json: Schema = {};
export const str: Schema = { type: "string" },
  num: Schema = { type: "number" },
  bool: Schema = { type: "boolean" };
export const scalar: Schema = { type: ["number", "boolean", "string", "null"] };
export const list = (items: Schema = json): Schema => ({ type: "array", items });
export const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });
export const actionSlot = ref("ActionExpression");
export const stepSlot = ref("ActionStep");

export function record(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    !(v instanceof ComponentValue) &&
    !(v instanceof ActionValue)
  );
}
export function safeKey(key: string) {
  return !(key in Object.prototype) && key !== "prototype";
}
const astTags = new Set(
  "Comp Ref StateRef RuntimeRef BinOp UnaryOp Ternary Member Index Assign Str Num Bool Null Arr Obj Ph".split(" "),
);
export function inertRecord(value: Record<string, unknown>) {
  return (
    !(typeof value.k === "string" && astTags.has(value.k)) &&
    value.__reactive === undefined &&
    !Array.isArray(value.steps) &&
    !(value.type === "element" && Object.hasOwn(value, "typeName"))
  );
}
export function itemsOf(s: Schema): Schema {
  if (s === anySlot) return s;
  if (s.anyOf) return { anyOf: s.anyOf.filter((x) => x.type === "array").map((x) => x.items ?? json) };
  return s.items ?? json;
}

export function matches(v: unknown, s: Schema): boolean {
  if (s === anySlot || v === unknownItem) return true;
  if (s.anyOf) return s.anyOf.some((option) => matches(v, option));
  if (s.$ref)
    return v instanceof ActionValue
      ? [stepSlot.$ref, actionSlot.$ref].includes(s.$ref)
      : v instanceof ComponentValue && s.$ref === `#/$defs/${v.name}`;
  if (v instanceof ComponentValue || v instanceof ActionValue || v === undefined) return false;
  const t = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  if (
    (s.type && ![s.type].flat().includes(t)) ||
    (s.enum && (typeof v !== "string" || !s.enum.includes(v))) ||
    (s.const !== undefined && v !== s.const)
  )
    return false;
  if (Array.isArray(v))
    return (
      v.length >= (s.minItems ?? 0) &&
      v.length <= (s.maxItems ?? Infinity) &&
      v.every((x) => matches(x, s.items ?? json))
    );
  if (record(v)) {
    if (!inertRecord(v)) return false;
    if (
      !Object.keys(v).every((key) => {
        if (!safeKey(key)) return false;
        const prop = s.properties?.[key] ?? s.additionalProperties;
        return prop !== false && matches(v[key], typeof prop === "object" ? prop : json);
      })
    )
      return false;
    return (s.required ?? []).every((key) => Object.hasOwn(v, key) || s.properties?.[key]?.default !== undefined);
  }
  return typeof v === "string" || typeof v === "boolean" || v === null || (typeof v === "number" && Number.isFinite(v));
}

// The SDK owns arithmetic, rounding, comparison, filtering and sorting semantics. Only pass
// already-checked inert operands, not source syntax or a runtime store, to its pure evaluator.
export function pureCall(name: string, args: unknown[]) {
  return pure({ k: "Comp", name, args: args.map((_, i) => ({ k: "Ref", n: String(i) })) }, args);
}
export function pure(node: ASTNode, args: unknown[]) {
  if (args.includes(unknownItem)) return unknownItem;
  return evaluate(node, { getState: () => null, resolveRef: (key) => args[Number(key)] });
}
