import type { ASTNode } from "@openuidev/lang-core";

import { isAction, isActionData } from "../shared/actions";
import { isControlRules } from "../shared/control-rules";
import type { EvaluateFailure } from "../shared/display";
import { fieldBinding, isBindingName, isValidInputs, utf8Length, type OpenUIInputs } from "../shared/inputs";
import { EVALUATION_LIMITS, PROTOCOL_LIMITS, RENDER_LIMITS } from "../shared/limits";
import { isWebUrl } from "../shared/url";
import { components, definitions, type Schema } from "./support";
import { builtins, ProgramError, type Declaration } from "./syntax";
import {
  actionSlot,
  ActionValue,
  anySlot,
  bool,
  ComponentValue,
  inertRecord,
  itemsOf,
  json,
  list,
  matches,
  num,
  pure,
  pureCall,
  record,
  ref,
  safeKey,
  scalar,
  stepSlot,
  str,
  unknownItem,
} from "./validation-values";

const reserved = new Set([
  "true",
  "false",
  "null",
  "Query",
  "Mutation",
  "Action",
  "Run",
  "OpenUrl",
  "Set",
  "Reset",
  "ToAssistant",
  ...builtins,
]);
const safeName = (name: string) =>
  !(name in Object.prototype) && name !== "prototype" && !reserved.has(name) && !Object.hasOwn(definitions, name);
const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const controls = new Set(
  "Input TextArea Slider Select DatePicker RadioGroup SwitchGroup CheckBoxGroup OptionCards Chips EditableTable".split(
    " ",
  ),
);
const cell: Schema = {
  anyOf: [
    scalar,
    ..."Button IconButton Text BoldText Icon Tag Image IconText ImageText ImageTextLarge MetricIndicatorInline MetricIndicatorWithStrikethrough"
      .split(" ")
      .map(ref),
  ],
};
const tableData: Schema = { anyOf: [list(cell), cell] };
const valueTypes = {
  text: str,
  flag: bool,
  handles: { ...list(num), minItems: 1, maxItems: 8 },
  selection: list(str),
  flags: { type: "object", additionalProperties: bool },
  range: {
    type: "object",
    properties: { start: str, end: str },
    required: ["start", "end"],
    additionalProperties: false,
  },
  rows: definitions.EditableTable.properties!.value,
} satisfies Record<string, Schema>;
type Shape = keyof typeof valueTypes;
type Place = {
  form?: string;
  slot?: "field" | "control";
  domain?: Set<string>;
  stateDefault?: boolean;
  locals?: ReadonlyMap<string, unknown>;
  copies?: number;
  boundValue?: Schema;
  tableIdentity?: boolean;
};

export function validateProgram(statements: Declaration[], inputs: OpenUIInputs) {
  const declarations = new Map<string, Declaration>();
  const defaults: Record<string, unknown> = {};
  const bindings = new Map<string, Shape>();
  const privateKeys = new Set<string>();
  const sites = new Map<string, string>();
  const domains = new Map<string, Set<string>>();
  const reached = new Set<string>(),
    visiting = new Set<string>();
  let at: EvaluateFailure["at"],
    reachable = true,
    work = 0,
    space = 0,
    componentTextBytes = 0;

  if (!isValidInputs(inputs)) fail("invalid_value", "Invalid input record");
  for (const d of statements) {
    at = { statement: d.id.slice(0, 256), line: d.line };
    if (d.id.length > 256 || !safeName(d.id.replace(/^\$/, "")) || d.id === "$value") fail("reserved_name", d.id);
    if (declarations.has(d.id)) fail("duplicate_declaration", d.id);
    declarations.set(d.id, d);
  }
  const root = declarations.get("root");
  if (!root || root.node.k !== "Comp" || root.node.name !== "Card") fail("invalid_root", "Expected root = Card([...])");

  checkDeclaration(root);
  reachable = false;
  for (const d of statements) if (d !== root && !reached.has(d.id)) checkDeclaration(d);

  checkDomainCycles();
  for (const key of Object.keys(inputs)) if (!bindings.has(key)) fail("unknown_binding", key);
  const rememberable = [...bindings.keys()].filter((key) => !privateKeys.has(key));
  const state = Object.fromEntries(Object.entries(inputs).filter(([key]) => key.startsWith("$")));
  return { state, defaults, rememberable };

  function fail(code: string, detail: string): never {
    throw new ProgramError(code, detail, at);
  }
  function checkDeclaration(d: Declaration) {
    at = { statement: d.id, line: d.line };
    visiting.add(d.id);
    const state = d.id.startsWith("$");
    const v = visit(d.node, state ? json : anySlot, { stateDefault: state }, 1);
    if (state) defaults[d.id] = v;
    visiting.delete(d.id);
  }
  function checkDomainCycles() {
    for (const [key, deps] of domains) {
      const queue = [...deps],
        seen = new Set<string>();
      while (queue.length) {
        const next = queue.pop()!;
        if (next === key) fail("unsupported_binding", `Cyclic field domain: ${key}`);
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(...(domains.get(next) ?? []));
        }
      }
    }
  }

  // Count intermediate lists and text too: they may never make it into the projected document.
  function charge(units: number) {
    if ((work += units) > EVALUATION_LIMITS.workUnits) fail("limit", "Expression expansion limit");
  }
  function measure(value: unknown) {
    charge(1);
    if (typeof value === "number" && !Number.isFinite(value)) fail("invalid_value", "Expected a finite number");
    if (typeof value === "string") {
      if (value.length > RENDER_LIMITS.textChars || (space += utf8Length(value)) > EVALUATION_LIMITS.expandedTextBytes)
        fail("limit", "Expanded text limit");
    } else if (Array.isArray(value)) {
      value.forEach(measure);
    } else if (record(value))
      for (const [key, item] of Object.entries(value)) {
        measure(key);
        measure(item);
      }
  }
  function constant(node?: ASTNode) {
    const seen = new Set<string>();
    while (node?.k === "Ref") {
      if (seen.has(node.n)) fail("cycle", node.n);
      seen.add(node.n);
      node = declarations.get(node.n)?.node;
    }
    return node;
  }
  function constantString(node: ASTNode | undefined, fallback?: string) {
    const literal = constant(node);
    if ((!literal || literal.k === "Null") && fallback !== undefined) return fallback;
    if (literal?.k !== "Str") fail("unsupported_binding", "Expected a constant string");
    return literal.v;
  }
  function expect(value: unknown, s: Schema) {
    if (!matches(value, s)) {
      const expected = s.$ref?.split("/").pop() ?? s.enum?.join(" | ") ?? s.type ?? "a permitted value";
      fail(
        "invalid_argument",
        `Unexpected ${value instanceof ComponentValue ? value.name : Array.isArray(value) ? "array" : typeof value}, expected ${expected}`,
      );
    }
    return value;
  }
  function bind(key: string, shape: Shape) {
    if (!reachable) return;
    if (!isBindingName(key)) fail("unsupported_binding", "Invalid binding name");
    if (bindings.has(key) && bindings.get(key) !== shape)
      fail("unsupported_binding", `Incompatible controls for ${key}`);
    bindings.set(key, shape);
    if (bindings.size > RENDER_LIMITS.bindings) fail("limit", "Too many writable fields");
    if (Object.hasOwn(inputs, key) && !matches(inputs[key], valueTypes[shape]))
      fail("invalid_value", `Invalid value shape for ${key}`);
  }
  function field(name: string, args: Record<string, ASTNode>, place: Place) {
    if (place.copies) fail("unsupported_binding", "@Each cannot generate writable controls");
    if (reachable && place.slot !== "control")
      fail("unsupported_binding", "Place the control in FormControl inside Form");
    const fieldName = constantString(args.name);
    if (
      !fieldName.length ||
      fieldName.length > 256 ||
      fieldName in Object.prototype ||
      fieldName === "prototype" ||
      /[\ud800-\udfff]/u.test(fieldName)
    )
      fail("unsupported_binding", "Invalid field name");
    const site = fieldBinding(place.form ?? "", fieldName);
    const value = args.value;
    const password = name === "Input" && constantString(args.type, "text") === "password";
    const mode =
      name === "DatePicker"
        ? constantString(args.mode, "single")
        : name === "Chips" || name === "OptionCards"
          ? constantString(args.type, name === "Chips" ? "multiple" : "single")
          : undefined;
    const shape: Shape =
      name === "Slider"
        ? "handles"
        : name === "EditableTable"
          ? "rows"
          : name === "SwitchGroup" || name === "CheckBoxGroup"
            ? "flags"
            : mode === "range"
              ? "range"
              : mode === "multiple"
                ? "selection"
                : "text";
    if (password && value && value.k !== "Null")
      fail("sensitive_binding", "Password fields have no value binding or default");
    if (value && value.k !== "Null" && value.k !== "StateRef")
      fail("unsupported_binding", "value must be a direct $variable");
    const key = value?.k === "StateRef" ? value.n : site;
    if (reachable) {
      const identity = password ? "password" : key;
      if (sites.has(site) && sites.get(site) !== identity)
        fail("unsupported_binding", "Field name has conflicting bindings");
      sites.set(site, identity);
    }
    if (!password) {
      bind(key, shape);
      if (reachable && name !== "Slider" && name !== "Select") privateKeys.add(key);
    }
    return { key, shape };
  }

  function visit(node: ASTNode, s: Schema, place: Place, depth: number): unknown {
    charge(place.copies ?? 1);
    if (depth > EVALUATION_LIMITS.expressionDepth) fail("limit", "Expression nesting limit");
    const child = (arg: ASTNode, schema: Schema = json, p: Place = place) =>
      visit(arg, schema, node.k === "Comp" && p.copies ? { ...p, copies: p.copies * 2 } : p, depth + 1);
    const done = (v: unknown) => {
      measure(v);
      return expect(v, s);
    };
    if (
      (s === actionSlot || s === stepSlot || s.$ref === actionSlot.$ref) &&
      !["Ref", "Ternary", "Comp"].includes(node.k)
    )
      fail("unsupported_action", "Expected an action call, not data");
    switch (node.k) {
      case "Ref":
      case "StateRef": {
        if (node.k === "Ref" && place.locals?.has(node.n)) return done(place.locals.get(node.n));
        const d = declarations.get(node.n);
        if (!d) fail("unknown_reference", node.n);
        if (visiting.has(node.n)) fail("cycle", node.n);
        const state = node.k === "StateRef";
        if (state && place.stateDefault) fail("unsupported_binding", "State defaults cannot read state");
        if (state) place.domain?.add(node.n);
        reached.add(node.n);
        visiting.add(node.n);
        const outer = at;
        at = { statement: d.id, line: d.line };
        // A named declaration cannot capture an @Each iterator from the use site.
        const v = child(d.node, state ? json : s, {
          ...place,
          locals: undefined,
          boundValue: undefined,
          tableIdentity: false,
          stateDefault: state || place.stateDefault,
        });
        if (state && place.boundValue) expect(v, place.boundValue);
        if (state && place.tableIdentity && Object.hasOwn(inputs, node.n)) {
          const initial = Array.isArray(v) ? v : [];
          const edited = inputs[node.n];
          if (
            !Array.isArray(edited) ||
            edited.length !== initial.length ||
            edited.some((row, i) => !record(row) || row.id !== initial[i].id)
          )
            fail("invalid_value", "Table row identities must not change");
        }
        if (state) defaults[d.id] = v;
        at = outer;
        visiting.delete(node.n);
        return state ? done(Object.hasOwn(inputs, node.n) ? inputs[node.n] : v) : v;
      }
      case "Num":
      case "Bool":
      case "Str":
        return done(node.v);
      case "Null":
        return done(null);
      case "Arr":
        return done(node.els.map((n) => child(n, itemsOf(s))));
      case "Obj": {
        if (node.entries.length > 128) fail("limit", "Too many object keys");
        const result: Record<string, unknown> = Object.create(null);
        for (const [key, v] of node.entries) {
          if (!safeKey(key)) fail("unsupported_expression", "Reserved object key");
          if ((key === "k" || key === "steps") && !["Str", "Num", "Null", "Bool", "Arr"].includes(constant(v)?.k ?? ""))
            fail("unsupported_expression", "Reserved SDK markers cannot be computed");
          if (Object.hasOwn(result, key)) fail("invalid_argument", `Duplicate object key: ${key}`);
          const prop = s.properties?.[key] ?? s.additionalProperties;
          result[key] = child(v, typeof prop === "object" ? prop : json);
        }
        if (!inertRecord(result)) fail("unsupported_expression", "SDK markers are not data");
        return done(result);
      }
      case "Ternary": {
        const condition = child(node.cond, bool);
        const yes = child(node.then, s),
          no = child(node.else, s);
        return condition === unknownItem ? unknownItem : condition ? yes : no;
      }
      case "UnaryOp":
        return done(
          pure({ ...node, operand: { k: "Ref", n: "0" } }, [child(node.operand, node.op === "!" ? bool : num)]),
        );
      case "BinOp": {
        const operand = ["-", "*", "/", "%"].includes(node.op) ? num : ["&&", "||"].includes(node.op) ? bool : scalar;
        const values = [child(node.left, operand), child(node.right, operand)];
        return done(pure({ ...node, left: { k: "Ref", n: "0" }, right: { k: "Ref", n: "1" } }, values));
      }
      case "Member":
      case "Index": {
        const obj = child(node.obj);
        const index = node.k === "Member" ? node.field : child(node.index);
        if (typeof index === "string" && (!safeKey(index) || (node.k === "Index" && constant(node.index)?.k !== "Str")))
          fail("unsupported_expression", "Object keys must be safe constants");
        if (
          index !== unknownItem &&
          typeof index !== "string" &&
          !(typeof index === "number" && Number.isSafeInteger(index) && index >= 0)
        )
          fail("invalid_argument", "Expected a nonnegative integer index");
        if (obj === unknownItem || index === unknownItem) return done(unknownItem);
        if (obj === null) return done(null);
        if (Array.isArray(obj)) {
          if (node.k === "Index") {
            if (typeof index !== "number") fail("invalid_argument", "Expected numeric array index");
            return done(obj[index] ?? null);
          }
          if (node.field === "length") return done(obj.length);
          return done(
            obj.map((v) => {
              if (!record(v) && v !== null) fail("invalid_argument", "Pluck requires an array of objects");
              return v && Object.hasOwn(v, node.field) ? v[node.field] : null;
            }),
          );
        }
        if (!record(obj) || typeof index !== "string")
          fail("invalid_argument", "Member access requires data objects or arrays");
        return done(Object.hasOwn(obj, index) ? obj[index] : null);
      }
      case "Comp": {
        const { name, args } = node;
        if (node.fn) fail("unsupported_call", name);
        const arity = (min: number, max = min) => {
          if (args.length < min || args.length > max) fail("invalid_argument", `Wrong argument count for ${name}`);
        };
        if (name === "Action" || name === "ToAssistant" || name === "OpenUrl") {
          if ((s.$ref !== actionSlot.$ref && s !== stepSlot) || (name === "Action" && s === stepSlot))
            fail("unsupported_action", "Place an action on an action prop");
          if (name === "Action") {
            arity(1);
            const plan = constant(args[0]);
            if (plan?.k !== "Arr" || !plan.els.length)
              fail("unsupported_action", "Expected a literal step list or its reference");
            if (plan.els.length > PROTOCOL_LIMITS.actionSteps) fail("limit", "Too many action steps");
            const steps = child(args[0], list(stepSlot)) as (ActionValue | typeof unknownItem)[];
            if (steps.includes(unknownItem)) return unknownItem;
            const value = new ActionValue(steps.flatMap((step) => (step instanceof ActionValue ? step.steps : [])));
            if (!isAction({ steps: value.steps })) fail("limit", "Action plan size limit");
            return value;
          } else {
            arity(1, name === "ToAssistant" ? 2 : 1);
            const text = child(args[0], str);
            if (typeof text === "string") {
              if (name === "OpenUrl" && !isWebUrl(text)) fail("unsupported_url", "Expected an absolute HTTP(S) URL");
              if (name === "ToAssistant" && Buffer.byteLength(text) > PROTOCOL_LIMITS.draftBytes)
                fail("limit", "Draft size limit");
            }
            let context = args[1] ? child(args[1]) : undefined;
            if (
              context !== undefined &&
              context !== unknownItem &&
              [...(place.locals?.values() ?? [])].includes(unknownItem)
            )
              context = JSON.parse(JSON.stringify(context, (_, v) => (v === unknownItem ? null : v)));
            if (context !== undefined && context !== unknownItem && !isActionData(context))
              fail("limit", "Action context size limit");
            if (typeof text !== "string" || context === unknownItem) return unknownItem;
            const value = new ActionValue([
              name === "OpenUrl"
                ? { kind: "openUrl", url: text }
                : { kind: "draft", message: text, ...(context !== undefined && { context }) },
            ]);
            if (!isAction({ steps: value.steps })) fail("limit", "Draft and context size limit");
            return value;
          }
        }
        if (builtins.has(name)) {
          if (s.$ref === actionSlot.$ref || s === stepSlot)
            fail("unsupported_action", "Actions must come from action calls");
          if (name === "Each") {
            arity(3);
            const rows = child(args[0], list());
            const iterator = args[1];
            if (
              iterator.k !== "Str" ||
              !identifier.test(iterator.v) ||
              !safeName(iterator.v) ||
              declarations.has(iterator.v) ||
              place.locals?.has(iterator.v)
            )
              fail("invalid_argument", "Invalid or shadowed @Each iterator");
            const values = Array.isArray(rows) ? rows : [];
            if (values.length > RENDER_LIMITS.childrenPerNode) fail("limit", "@Each expansion limit");
            const template = (v: unknown) =>
              child(args[2], itemsOf(s), {
                ...place,
                locals: new Map(place.locals).set(iterator.v, v),
                copies: (place.copies ?? 1) * 2,
              });
            if (!values.length) template(unknownItem);
            return done(values.map(template));
          }
          const pathCall = name === "Filter" || name === "Sort";
          arity(
            name === "Filter" ? 4 : name === "Sort" ? 2 : 1,
            name === "Filter" ? 4 : name === "Sort" ? 3 : name === "Round" ? 2 : 1,
          );
          const numeric = ["Sum", "Avg", "Min", "Max"].includes(name),
            elementwise = ["Round", "Floor", "Ceil", "Abs"].includes(name);
          const values = [child(args[0], numeric ? list(num) : elementwise ? { anyOf: [num, list(num)] } : list())];
          if (pathCall) {
            const path = constantString(args[1]);
            const parts = path === "" ? [] : path.split(".");
            if (parts.length > 8 || parts.some((p) => !identifier.test(p) || !safeKey(p)))
              fail("unsupported_expression", "Unsafe field path");
            values.push(child(args[1], str));
            if (Array.isArray(values[0]))
              for (const item of values[0]) {
                let v = item;
                for (const p of parts) {
                  if (v == null || v === unknownItem) break;
                  if (!record(v)) fail("invalid_argument", "Field path requires objects");
                  v = Object.hasOwn(v, p) ? v[p] : null;
                }
                expect(v, scalar);
              }
            if (args[2])
              values.push(
                child(args[2], {
                  type: "string",
                  enum: name === "Sort" ? ["asc", "desc"] : ["==", "!=", "<", ">", "<=", ">=", "contains"],
                }),
              );
            if (args[3]) values.push(child(args[3], scalar));
          } else if (args[1]) {
            const digits = child(args[1], num);
            if (
              digits !== unknownItem &&
              !(typeof digits === "number" && Number.isInteger(digits) && Math.abs(digits) <= 15)
            )
              fail("invalid_argument", "Round precision must be between -15 and 15");
            values.push(digits);
          }
          return done(pureCall(name, values));
        }
        const component = components.get(name);
        if (!component) fail("unsupported_call", name);
        if (args.length > component.keys.length) fail("unsupported_prop", `Extra argument to ${name}`);
        const props = Object.fromEntries(args.map((n, i) => [component.keys[i], n]));
        const values: Record<string, unknown> = {};
        const form = name === "Form" ? constantString(props.name) : place.form;
        if (name === "Form" && (place.form !== undefined || /[\ud800-\udfff]/u.test(form!) || form!.length > 256))
          fail("unsupported_binding", "Invalid or nested form");
        if (name === "FormControl" && reachable && place.slot !== "field")
          fail("unsupported_binding", "FormControl must belong to Form.fields");
        const control = controls.has(name) ? field(name, props, place) : undefined;
        const domain = new Set<string>();
        if (name === "Callout" && props.visible?.k === "StateRef") {
          if (place.copies) fail("unsupported_binding", "@Each cannot generate a dismiss binding");
          bind(props.visible.n, "flag");
          if (reachable) privateKeys.add(props.visible.n);
        }
        for (const key of component.keys) {
          const arg = props[key],
            spec = component.schema.properties![key];
          if (!arg || arg.k === "Null") {
            if (component.schema.required?.includes(key) && spec.default === undefined)
              fail("invalid_argument", `Missing ${name}.${key}`);
            continue;
          }
          if (!component.supported.includes(key)) fail("unsupported_prop", `${name}.${key}`);
          const bindingSchema =
            control && key === "value"
              ? { anyOf: [valueTypes[control.shape], { type: "null" }] }
              : name === "Callout" && key === "visible" && arg.k === "StateRef"
                ? bool
                : undefined;
          const schema =
            control && key === "rules"
              ? json
              : bindingSchema
                ? bindingSchema
                : name === "Col" && key === "data"
                  ? tableData
                  : spec;
          values[key] = child(arg, schema, {
            ...place,
            form,
            boundValue: bindingSchema,
            tableIdentity:
              control?.shape === "rows" && key === "value" && (!Array.isArray(values.data) || !values.data.length),
            slot:
              name === "Form" && key === "fields"
                ? "field"
                : name === "FormControl" && key === "input"
                  ? "control"
                  : undefined,
            domain:
              control && ["min", "max", "step", "items", "columns", "data", "defaultValue"].includes(key)
                ? domain
                : place.domain,
          });
          if (
            typeof values[key] === "string" &&
            (componentTextBytes += Buffer.byteLength(values[key])) > EVALUATION_LIMITS.expandedTextBytes
          )
            fail("limit", "Expanded component text exceeds the response budget");
        }
        if (control && reachable) {
          const deps = domains.get(control.key) ?? new Set<string>();
          for (const d of domain) deps.add(d);
          domains.set(control.key, deps);
        }
        if (control && Array.isArray(values.items)) {
          if (values.items.length > RENDER_LIMITS.optionsPerField) fail("limit", "Too many field options");
          const keys = values.items
            .map((item: ComponentValue) => item.props.value ?? item.props.name)
            .filter((k) => k !== unknownItem);
          if (new Set(keys).size !== keys.length) fail("invalid_domain", "Duplicate field option");
        }
        if (control && values.rules !== undefined && !isControlRules(values.rules))
          fail("invalid_domain", "Invalid field rules");
        for (const url of [
          values.src,
          values.bgImageSrc,
          record(values.image) ? values.image.src : undefined,
          ...(name === "ImageGallery" && Array.isArray(values.images) ? values.images.map((v) => v.src) : []),
        ]) {
          if (typeof url === "string" && !isWebUrl(url))
            fail("unsupported_url", "Expected an absolute HTTP(S) image URL");
        }
        if (name === "Slider" && typeof values.min === "number" && typeof values.max === "number") {
          const step = values.step ?? 1;
          if (
            values.min >= values.max ||
            (typeof step === "number" &&
              (step <= 0 || !Number.isSafeInteger(Math.floor((values.max - values.min) / step))))
          )
            fail("invalid_domain", "Invalid slider bounds or step");
        }
        if (
          ["PieChart", "RadialChart", "SingleStackedBarChart"].includes(name) &&
          Array.isArray(values.labels) &&
          values.labels.length
        ) {
          const slices = values.labels[0] instanceof ComponentValue;
          if (slices === (values.values != null))
            fail("invalid_component", "Provide labels and values, or Slice[] alone");
        }
        return done(new ComponentValue(name, values));
      }
      default:
        return fail("unsupported_expression", node.k);
    }
  }
}
