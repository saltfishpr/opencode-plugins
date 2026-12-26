import { isReactiveAssign, type ElementNode, type Store } from "@openuidev/lang-core";

import { inControlDomain, isControlRules, rulesApplyTo, sliderTick } from "../shared/control-rules";
import { isControlNode, type FormField } from "../shared/controls";
import { isRecord } from "../shared/guards";
import { fieldBinding, type OpenUIInputs } from "../shared/inputs";
import { RENDER_LIMITS } from "../shared/limits";
import { array, choice, element, flag, invalid, number, optional, optionalFields, runs, text } from "./project-parts";
import { ProgramError } from "./syntax";

function bounded(value: unknown, limit: number): unknown[] {
  const items = array(value);
  if (items.length > limit) invalid("Too many control items", "limit");
  return items;
}

function declaredControl({ typeName, props: p }: ElementNode, bind: string): unknown {
  const items = (name: string) =>
    bounded(p.items ?? [], RENDER_LIMITS.optionsPerField).map((i) => element(i, name).props);
  switch (typeName) {
    case "Input": {
      const inputType = choice(p.type, "text", "email", "number", "url", "password") ?? "text";
      return {
        kind: "input",
        inputType,
        ...optionalFields({ placeholder: optional(p.placeholder) }),
        ...(inputType !== "password" && { bind, value: "" }),
      };
    }
    case "TextArea": {
      const rows = p.rows == null ? undefined : Math.min(12, Math.max(1, Math.round(number(p.rows))));
      return { kind: "textarea", bind, value: "", ...optionalFields({ placeholder: optional(p.placeholder), rows }) };
    }
    case "Slider":
      return {
        kind: "slider",
        bind,
        variant: choice(p.variant, "continuous", "discrete") ?? "continuous",
        min: number(p.min),
        max: number(p.max),
        step: number(p.step ?? 1),
        value: p.defaultValue ?? [p.min],
        ...optionalFields({ label: optional(p.label) }),
      };
    case "Select":
      return {
        kind: "select",
        bind,
        options: items("SelectItem").map((i) => ({ value: text(i.value), label: text(i.label) })),
        ...optionalFields({ placeholder: optional(p.placeholder), size: choice(p.size, "small", "medium", "large") }),
      };
    case "RadioGroup":
      return {
        kind: "radioGroup",
        bind,
        ...optionalFields({ value: optional(p.defaultValue) }),
        items: items("RadioItem").map((i) => ({
          label: text(i.label),
          value: text(i.value),
          ...optionalFields({ description: optional(i.description) }),
        })),
      };
    case "DatePicker":
      return { kind: "datePicker", bind, mode: choice(p.mode, "single", "range") ?? "single" };
    case "CheckBoxGroup":
    case "SwitchGroup": {
      const toggles = items(typeName === "CheckBoxGroup" ? "CheckBoxItem" : "SwitchItem");
      const options = toggles.map((i) => ({
        name: text(i.name),
        ...optionalFields({ label: optional(i.label), description: optional(i.description) }),
      }));
      const value = Object.fromEntries(toggles.map((i) => [text(i.name), flag(i.defaultChecked) ?? false]));
      return typeName === "CheckBoxGroup"
        ? { kind: "checkboxGroup", bind, items: options, value }
        : {
            kind: "switchGroup",
            bind,
            items: options,
            value,
            ...optionalFields({ variant: choice(p.variant, "clear", "card", "sunk") }),
          };
    }
    case "Chips":
    case "OptionCards": {
      const chips = typeName === "Chips";
      const multiple = (choice(p.type, "single", "multiple") ?? (chips ? "multiple" : "single")) === "multiple";
      // Chat accepts both spellings for a declared default; a submitted binding must already have the mode's shape.
      const defaults = Array.isArray(p.defaultValue)
        ? bounded(p.defaultValue, RENDER_LIMITS.optionsPerField).map(text)
        : p.defaultValue == null || p.defaultValue === ""
          ? []
          : [text(p.defaultValue)];
      const selection = optionalFields({ value: multiple ? defaults : defaults[0] });
      if (chips)
        return {
          kind: "chips",
          bind,
          multiple,
          ...selection,
          items: items("ChipItem").map((i) => ({
            value: text(i.value),
            label: text(i.label),
            ...optionalFields({
              disabled: flag(i.disabled),
              icon: i.icon == null ? undefined : text(element(i.icon, "Icon").props.name),
            }),
          })),
        };
      return {
        kind: "optionCards",
        bind,
        multiple,
        ...selection,
        items: items("OptionCard").map((i) => ({
          value: text(i.value),
          title: text(i.title),
          ...optionalFields({
            disabled: flag(i.disabled),
            subtitle: optional(i.subtitle),
            top: i.topContent == null ? undefined : runs(element(i.topContent, "Icon", "Image"))[0],
          }),
        })),
      };
    }
    case "EditableTable": {
      const columns = bounded(p.columns ?? [], RENDER_LIMITS.tableColumns).map((column, i) => {
        if (!isRecord(column)) invalid("Expected table column");
        const type =
          choice(column.type, "text", "number", "date-single", "select", "url") ??
          invalid("Expected table column type");
        const key = column.key == null ? String(i) : text(column.key);
        const options =
          column.options == null
            ? undefined
            : bounded(column.options, RENDER_LIMITS.optionsPerField).map((o) => {
                if (!isRecord(o)) invalid("Expected select option");
                return { value: text(o.value), label: text(o.label) };
              });
        return {
          type: type === "date-single" ? "date" : type,
          key,
          header: optional(column.header) ?? "",
          ...optionalFields({
            options,
            width: column.width == null ? undefined : Math.min(320, Math.max(48, number(column.width))),
          }),
        };
      });
      return { kind: "editableTable", bind, columns, rows: bounded(p.data ?? [], RENDER_LIMITS.tableRows) };
    }
    default:
      return invalid(typeName, "unsupported_control");
  }
}

export function projectField(value: unknown, store: Store, formName: string, inputs: OpenUIInputs): FormField {
  const wrapper = element(value);
  const el = wrapper.typeName === "FormControl" ? element(wrapper.props.input) : wrapper;
  const p = el.props;
  try {
    const name = text(p.name);
    const implicit = fieldBinding(formName, name);
    const password = el.typeName === "Input" && p.type === "password";
    if (password && (p.value != null || Object.hasOwn(inputs, implicit)))
      invalid("Password must stay local", "sensitive_binding");
    let bind = implicit,
      current: unknown;
    if (p.value != null) {
      if (!isReactiveAssign(p.value) || p.value.expr.k !== "StateRef" || p.value.expr.n !== "$value")
        invalid("Expected a direct state binding", "unsupported_binding");
      bind = p.value.target;
      current = store.get(bind);
    }
    if (Object.hasOwn(inputs, bind)) current = inputs[bind];

    const declared = declaredControl(el, bind);
    if (!isControlNode(declared)) invalid("Malformed control configuration", "invalid_domain");
    let control = declared;
    if (current != null) {
      const edited =
        declared.kind === "editableTable" ? { ...declared, rows: current } : { ...declared, value: current };
      if (!isControlNode(edited)) invalid("Value does not match the field shape", "invalid_value");
      if (
        edited.kind === "editableTable" &&
        declared.kind === "editableTable" &&
        (p.value == null || declared.rows.length > 0) &&
        (edited.rows.length !== declared.rows.length || edited.rows.some((row, i) => row.id !== declared.rows[i]!.id))
      )
        invalid("Table row identities must not change", "invalid_value");
      control = edited;
    }
    if (control.kind === "slider" && Object.hasOwn(inputs, bind)) {
      const { min, max, step } = control;
      control = { ...control, value: control.value.map((v) => sliderTick(v, min, max, step) ?? v) };
    }
    const rules = p.rules ?? undefined;
    if (rules !== undefined && !isControlRules(rules)) invalid("Malformed control rules", "invalid_domain");
    if (rules !== undefined && !rulesApplyTo(rules, control))
      invalid("Rule does not apply to this field", "invalid_rule");
    return {
      name,
      control,
      ...optionalFields({ label: optional(wrapper.props.label), description: optional(wrapper.props.hint), rules }),
      ...(!inControlDomain(control) && { issue: "domain" as const }),
    };
  } catch (error) {
    const statement = el.statementId ?? wrapper.statementId ?? el.componentId?.split(".", 1)[0];
    if (error instanceof ProgramError && !error.at && statement) error.at = { statement: statement.slice(0, 256) };
    throw error;
  }
}
