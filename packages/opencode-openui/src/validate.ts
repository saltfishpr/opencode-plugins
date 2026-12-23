import type { ASTNode } from "@openuidev/lang-core";

import { DISPLAY_LIMITS, type EvaluateFailure, type OpenUIInputs } from "../shared/display";
import { components, definitions, type Schema } from "./support";
import { ProgramError, type Declaration } from "./syntax";

const reserved = new Set(
  "true false null Query Mutation Action Run OpenUrl Set Reset ToAssistant Count First Last Sum Avg Min Max Sort Filter Round Abs Floor Ceil Each".split(
    " ",
  ),
);
const controls = new Set(
  "Input TextArea DatePicker CheckBoxGroup RadioGroup SwitchGroup Chips OptionCards EditableTable".split(" "),
);

function accepts(schema: Schema, type: string, value?: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some((s) => accepts(s, type, value));
  if (schema.$ref) return schema.$ref === `#/$defs/${type}`;
  if (schema.type && ![schema.type].flat().includes(type)) return false;
  return !schema.enum || value === undefined || schema.enum.includes(String(value));
}
function expectedType(schema: Schema): string | undefined {
  if (schema.$ref) return schema.$ref.replace("#/$defs/", "");
  if (schema.anyOf) {
    const names = schema.anyOf.map(expectedType).filter((name): name is string => !!name);
    return names.length ? names.join(" | ") : undefined;
  }
  if (schema.type) return [schema.type].flat().join(" | ");
  return undefined;
}

type Placement = "root" | "cardChild" | "field" | "control" | "other";

export function validateProgram(statements: Declaration[], inputs: OpenUIInputs) {
  const declarations = new Map<string, Declaration>();
  const state = { ...inputs };
  const bindings = new Set<string>();
  const reached = new Set<string>();
  const visiting = new Set<string>();
  let at: EvaluateFailure["at"],
    visits = 0,
    chars = 0;
  function fail(code: string, detail: string): never {
    throw new ProgramError(code, detail, at);
  }
  for (const decl of statements) {
    at = { statement: decl.id.slice(0, 256), line: decl.line };
    const name = decl.id.startsWith("$") ? decl.id.slice(1) : decl.id;
    if (
      name in Object.prototype ||
      name === "prototype" ||
      decl.id === "$value" ||
      reserved.has(name) ||
      Object.hasOwn(definitions, name)
    )
      fail("reserved_name", decl.id);
    if (declarations.has(decl.id)) fail("duplicate_declaration", decl.id);
    declarations.set(decl.id, decl);
  }
  const root = declarations.get("root");
  if (!root || root.node.k !== "Comp" || root.node.name !== "Card") fail("invalid_root", "Expected root = Card([...])");

  function resolve(node: ASTNode | undefined) {
    const seen = new Set<string>();
    while (node?.k === "Ref") {
      if (seen.has(node.n)) fail("cycle", node.n);
      seen.add(node.n);
      const target = declarations.get(node.n);
      if (!target) fail("unknown_reference", node.n);
      node = target.node;
    }
    return node;
  }

  function checkBinding(name: string, props: Record<string, ASTNode>, placement: Placement) {
    const ref = props.value;
    if (placement !== "control" || ref?.k !== "StateRef" || bindings.has(ref.n))
      fail("unsupported_binding", `${name} requires one always-visible, directly bound field`);
    const def = declarations.get(ref.n)?.node;
    if (!def) fail("unknown_binding", ref.n);
    bindings.add(ref.n);
    if (bindings.size > DISPLAY_LIMITS.bindings) fail("limit", "Too many bound fields");
    if (resolve(props.name)?.k !== "Str") fail("unsupported_binding", "Field name must be constant");
    if (name === "Slider") {
      if (resolve(props.variant)?.k !== "Str") fail("unsupported_binding", "Slider variant must be constant");
      const min = resolve(props.min),
        max = resolve(props.max),
        step = resolve(props.step);
      if (min?.k !== "Num" || max?.k !== "Num" || (step && step.k !== "Null" && step.k !== "Num"))
        fail("unsupported_binding", "Slider bounds and step must be constant");
      const increment = step?.k === "Num" ? step.v : 1;
      if (
        !(min.v < max.v && Number.isFinite(increment) && increment > 0) ||
        def.k !== "Arr" ||
        def.els.length !== 1 ||
        def.els[0].k !== "Num"
      )
        fail("invalid_domain", ref.n);
      if (!Number.isSafeInteger(Math.floor((max.v - min.v) / increment)))
        fail("invalid_domain", "Slider range exceeds numeric precision");
      const sliderValue = (v: unknown, submitted: boolean): number => {
        if (!Array.isArray(v) || v.length !== 1 || !Number.isFinite(v[0])) fail("invalid_value", ref.n);
        const steps = (v[0] - min.v) / increment;
        const tick = Math.round(steps);
        if (!Number.isSafeInteger(tick) || tick < 0) fail("invalid_value", ref.n);
        const tolerance = Math.min(1e-8, Number.EPSILON * Math.max(1, Math.abs(steps)) * 4);
        if (v[0] >= min.v && v[0] <= max.v && Math.abs(steps - tick) <= tolerance) return v[0];
        // Desktop widens an f32 slider event to f64. Accept exactly the wire representation of a legal tick.
        const last = (max.v - min.v) / increment;
        const canonical = Math.abs(last - tick) <= tolerance ? max.v : min.v + tick * increment;
        if (!submitted || canonical > max.v || Math.fround(canonical) !== v[0])
          fail("invalid_value", `${ref.n} is off step`);
        return canonical;
      };
      sliderValue([def.els[0].v], false);
      if (Object.hasOwn(inputs, ref.n)) state[ref.n] = [sliderValue(inputs[ref.n], true)];
    } else {
      if (
        def.k !== "Str" ||
        props.items?.k !== "Arr" ||
        !props.items.els.length ||
        props.items.els.length > DISPLAY_LIMITS.optionsPerField
      )
        fail("invalid_domain", ref.n);
      const values = new Set<string>();
      for (const item of props.items.els) {
        if (item.k !== "Comp" || item.name !== "SelectItem" || item.args[0]?.k !== "Str" || item.args[1]?.k !== "Str")
          fail("unsupported_binding", "Select options must be constant SelectItem calls");
        if (values.has(item.args[0].v)) fail("invalid_domain", "Duplicate select option");
        values.add(item.args[0].v);
      }
      const candidates = Object.hasOwn(inputs, ref.n) ? [def.v, inputs[ref.n]] : [def.v];
      for (const v of candidates) if (typeof v !== "string" || !values.has(v)) fail("invalid_value", ref.n);
    }
  }

  function visit(node: ASTNode, schema: Schema, depth: number, placement: Placement) {
    if (++visits > DISPLAY_LIMITS.tokens || depth > DISPLAY_LIMITS.nestingDepth || chars > DISPLAY_LIMITS.responseChars)
      fail("limit", "Reference expansion limit exceeded");
    const child = (n: ASTNode, s: Schema = {}, p: Placement = "other") => visit(n, s, depth + 1, p);
    const type = (name: string, value?: unknown) => {
      if (!accepts(schema, name, value)) {
        const expected = expectedType(schema);
        fail("invalid_argument", `Unexpected ${name}${expected ? `, expected ${expected}` : ""}`);
      }
    };
    switch (node.k) {
      case "Ref":
      case "StateRef": {
        const target = declarations.get(node.n);
        if (!target) fail("unknown_reference", node.n);
        if (visiting.has(node.n)) fail("cycle", node.n);
        visiting.add(node.n);
        reached.add(node.n);
        const outer = at;
        at = { statement: node.n.slice(0, 256), line: target.line };
        child(target.node, schema, placement);
        if (node.k === "StateRef" && typeof inputs[node.n] === "string") chars += inputs[node.n].length;
        at = outer;
        visiting.delete(node.n);
        return;
      }
      case "Arr":
        type("array");
        if (schema.minItems && node.els.length < schema.minItems) fail("invalid_argument", "Array has too few items");
        node.els.forEach((n, i) => child(n, schema.prefixItems?.[i] ?? schema.items, placement));
        return;
      case "Num":
        type("number", node.v);
        if (!Number.isFinite(node.v)) fail("invalid_value", "Non-finite number");
        return;
      case "Str":
        type("string", node.v);
        chars += node.v.length;
        return;
      case "Bool":
        type("boolean");
        return;
      case "Null":
        type("null");
        return;
      case "Obj": {
        type("object");
        if (!schema.properties) fail("unsupported_expression", "Object literal is not allowed here");
        const seen = new Set<string>();
        for (const [key, value] of node.entries) {
          if (seen.has(key)) fail("invalid_argument", `Duplicate object key ${key}`);
          seen.add(key);
          const property = schema.properties[key];
          if (!property) fail("invalid_argument", `Unexpected object key ${key}`);
          child(value, property);
        }
        for (const required of schema.required ?? []) {
          if (!seen.has(required) && schema.properties[required]?.default === undefined)
            fail("invalid_argument", `Missing object key ${required}`);
        }
        return;
      }
      case "Ternary":
        child(node.cond, { type: "boolean" });
        child(node.then, schema);
        child(node.else, schema);
        return;
      case "UnaryOp":
        type(node.op === "!" ? "boolean" : "number");
        child(node.operand, { type: node.op === "!" ? "boolean" : "number" });
        return;
      case "BinOp": {
        const scalar = { type: ["string", "number", "boolean"] };
        const numeric = ["-", "*", "/", "%"].includes(node.op);
        if (node.op === "+") {
          if (!accepts(schema, "number") && !accepts(schema, "string")) fail("invalid_argument", "Unexpected addition");
        } else type(numeric ? "number" : "boolean");
        const operand = numeric
          ? { type: "number" }
          : node.op === "&&" || node.op === "||"
            ? { type: "boolean" }
            : scalar;
        child(node.left, operand);
        child(node.right, operand);
        return;
      }
      case "Comp": {
        const { name, args } = node;
        if (name === "First" && !node.fn) {
          if (args.length !== 1) fail("invalid_argument", "@First requires one array");
          child(args[0], { type: "array", prefixItems: [schema], minItems: 1 });
          return;
        }
        if (name === "ToAssistant" && !node.fn) {
          if (schema.$ref !== "#/$defs/ActionExpression" || args.length !== 1)
            fail("unsupported_action", "Expected @ToAssistant(message) on a button");
          child(args[0], { type: "string" });
          return;
        }
        const component = components.get(name);
        if (!component || node.fn)
          fail(
            controls.has(name)
              ? "unsupported_control"
              : name === "FollowUpItem"
                ? "unsupported_action"
                : "unsupported_call",
            name,
          );
        type(name);
        const { keys, supported, schema: spec } = component;
        if (args.length > keys.length) fail("unsupported_prop", `Extra argument to ${name}`);
        const props: Record<string, ASTNode> = Object.fromEntries(args.map((n, i) => [keys[i], n]));
        if (name === "Slider" || name === "Select") checkBinding(name, props, placement);
        if (
          (name === "Button" || name === "IconButton") &&
          (props.action?.k !== "Comp" || props.action.name !== "ToAssistant")
        )
          fail("unsupported_action", "Button needs explicit @ToAssistant(message)");
        for (const key of keys) {
          const value = props[key],
            property = spec.properties![key];
          if (!value || value.k === "Null") {
            if (spec.required?.includes(key) && property.default === undefined)
              fail("invalid_argument", `Missing ${name}.${key}`);
            continue;
          }
          const literal = resolve(value);
          const isDefault =
            literal &&
            (literal.k === "Str" || literal.k === "Bool" || literal.k === "Num") &&
            literal.v === property.default;
          if (!supported.includes(key) && !isDefault)
            fail(
              key === "action" || key === "actionLabel" ? "unsupported_action" : "unsupported_prop",
              `${name}.${key}`,
            );
          let next: Placement = "other";
          if (placement === "root" && name === "Card" && key === "children") next = "cardChild";
          if (placement === "cardChild" && name === "Form" && key === "fields") next = "field";
          if (placement === "field" && name === "FormControl" && key === "input") next = "control";
          const expected =
            name === "Series" && key === "values" ? { type: "array", items: { type: "number" } } : property;
          child(value, expected, next);
        }
        // A chart in an inactive branch is not projected by the runtime. Check known array shapes here too.
        const labels = resolve(props.labels);
        if (labels?.k === "Arr") {
          const checkLength = (values: ASTNode | undefined) => {
            const data = resolve(values);
            if (data?.k === "Arr" && data.els.length !== labels.els.length)
              fail("invalid_component", "Expected one value per label");
          };
          checkLength(props.values);
          const series = resolve(props.series);
          if (series?.k === "Arr")
            for (const entry of series.els) {
              const item = resolve(entry);
              if (item?.k === "Comp" && item.name === "Series") checkLength(item.args[1]);
            }
        }
        return;
      }
      default:
        fail("unsupported_expression", node.k);
    }
  }
  function check(decl: Declaration, p: Placement) {
    at = { statement: decl.id.slice(0, 256), line: decl.line };
    visiting.add(decl.id);
    visit(decl.node, {}, 1, p);
    visiting.delete(decl.id);
  }
  check(root, "root");
  for (const decl of statements) if (decl !== root && !reached.has(decl.id)) check(decl, "other");
  for (const key of Object.keys(inputs)) if (!bindings.has(key)) fail("unknown_binding", key);
  for (const decl of statements)
    if (decl.id.startsWith("$") && !bindings.has(decl.id))
      fail("unsupported_binding", `No always-visible control for ${decl.id}`);
  if (chars > DISPLAY_LIMITS.responseChars) fail("limit", "Expanded text limit exceeded");
  return state;
}
