import { inControlDomain, isControlRules, rulesApplyTo, validControlConfig } from "./control-rules";
import {
  hasOnlyKeys,
  isArrayOf,
  isBoolean,
  isFiniteNumber,
  isInteger,
  isOneOf,
  isOptionalString,
  isRecord,
  isSafeKey,
  isString,
} from "./guards";
import { isInlineRun, type InlineRun } from "./inline";
import { isBindingName, type EditableTableRow } from "./inputs";
import { RENDER_LIMITS } from "./limits";

export type ControlRules = {
  required?: boolean;
  email?: boolean;
  url?: boolean;
  numeric?: boolean;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

export type TextControl =
  | {
      kind: "input";
      bind: string;
      inputType: "text" | "email" | "number" | "url";
      value?: string;
      placeholder?: string;
    }
  | { kind: "input"; inputType: "password"; placeholder?: string; bind?: never; value?: never }
  | { kind: "textarea"; bind: string; value?: string; placeholder?: string; rows?: number }
  | {
      kind: "datePicker";
      bind: string;
      mode?: "single" | "range";
      value?: string | { start: string; end: string };
    };

export type EditableTableControl = {
  kind: "editableTable";
  bind: string;
  columns: {
    key: string;
    header: string;
    type: "text" | "number" | "date" | "select" | "url";
    width?: number;
    options?: { value: string; label: string }[];
  }[];
  rows: EditableTableRow[];
};

export type ControlNode =
  | {
      kind: "slider";
      bind: string;
      label?: string;
      variant: "continuous" | "discrete";
      min: number;
      max: number;
      step: number;
      value: number[];
    }
  | {
      kind: "select";
      bind: string;
      value?: string;
      placeholder?: string;
      size?: "small" | "medium" | "large";
      options: { value: string; label: string }[];
    }
  | TextControl
  | {
      kind: "checkboxGroup";
      bind: string;
      value?: Record<string, boolean>;
      items: { name: string; label: string; description?: string }[];
    }
  | {
      kind: "radioGroup";
      bind: string;
      value?: string;
      items: { value: string; label: string; description?: string }[];
    }
  | {
      kind: "switchGroup";
      bind: string;
      value?: Record<string, boolean>;
      variant?: "clear" | "card" | "sunk";
      items: { name: string; label?: string; description?: string }[];
    }
  | {
      kind: "chips";
      bind: string;
      multiple: boolean;
      value?: string | string[];
      items: { value: string; label: string; icon?: string; disabled?: boolean }[];
    }
  | {
      kind: "optionCards";
      bind: string;
      multiple: boolean;
      value?: string | string[];
      items: { value: string; title: string; subtitle?: string; top?: InlineRun; disabled?: boolean }[];
    }
  | EditableTableControl;

export type FormField = {
  name: string;
  label?: string;
  description?: string;
  rules?: ControlRules;
  issue?: "domain";
  control: ControlNode;
};

export function isFormField(value: unknown): value is FormField {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["name", "label", "description", "control", "rules", "issue"]) &&
    isString(value.name, 256) &&
    value.name.length > 0 &&
    isOptionalString(value.label, 512) &&
    isOptionalString(value.description, RENDER_LIMITS.textChars) &&
    isControlNode(value.control) &&
    (value.rules === undefined || (isControlRules(value.rules) && rulesApplyTo(value.rules, value.control))) &&
    value.issue === (inControlDomain(value.control) ? undefined : "domain")
  );
}

export function isControlNode(value: unknown): value is ControlNode {
  return isControlShape(value) && validControlConfig(value);
}

function isControlShape(value: unknown): value is ControlNode {
  if (!isRecord(value)) return false;
  if (value.kind === "input" && value.inputType === "password")
    return hasOnlyKeys(value, ["kind", "inputType", "placeholder"]) && isOptionalString(value.placeholder, 512);
  if (!isBindingName(value.bind)) return false;
  const checks = (v: unknown) =>
    v === undefined ||
    (isRecord(v) &&
      Object.keys(v).length <= RENDER_LIMITS.optionsPerField &&
      Object.keys(v).every((k) => k.length > 0 && k.length <= 256 && isSafeKey(k) && isBoolean(v[k])));
  switch (value.kind) {
    case "slider":
      return (
        hasOnlyKeys(value, ["kind", "bind", "variant", "min", "max", "step", "value", "label"]) &&
        isOptionalString(value.label, 512) &&
        isOneOf(value.variant, ["continuous", "discrete"] as const) &&
        isFiniteNumber(value.min) &&
        isFiniteNumber(value.max) &&
        value.min < value.max &&
        isFiniteNumber(value.step) &&
        value.step > 0 &&
        Array.isArray(value.value) &&
        value.value.length > 0 &&
        value.value.length <= 8 &&
        value.value.every(isFiniteNumber)
      );
    case "select":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "placeholder", "size", "options"]) &&
        isOptionalString(value.value, 512) &&
        isOptionalString(value.placeholder, 512) &&
        (value.size === undefined || isOneOf(value.size, ["small", "medium", "large"] as const)) &&
        isArrayOf(
          value.options,
          RENDER_LIMITS.optionsPerField,
          (option): option is { value: string; label: string } => {
            return (
              isRecord(option) &&
              hasOnlyKeys(option, ["value", "label"]) &&
              isString(option.value, 512) &&
              isString(option.label, 512)
            );
          },
        )
      );
    case "input":
      return (
        hasOnlyKeys(value, ["kind", "bind", "inputType", "value", "placeholder"]) &&
        isOneOf(value.inputType, ["text", "email", "number", "url"] as const) &&
        isOptionalString(value.value, RENDER_LIMITS.textChars) &&
        isOptionalString(value.placeholder, 512)
      );
    case "textarea":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "placeholder", "rows"]) &&
        (value.rows === undefined || isInteger(value.rows, 1, 12)) &&
        isOptionalString(value.value, RENDER_LIMITS.textChars) &&
        isOptionalString(value.placeholder, 512)
      );
    case "datePicker":
      return (
        hasOnlyKeys(value, ["kind", "bind", "mode", "value"]) &&
        (value.mode === undefined || isOneOf(value.mode, ["single", "range"] as const)) &&
        (value.value === undefined ||
          (value.mode !== "range" && isString(value.value, 128)) ||
          (value.mode === "range" &&
            isRecord(value.value) &&
            hasOnlyKeys(value.value, ["start", "end"]) &&
            isString(value.value.start, 128) &&
            isString(value.value.end, 128)))
      );
    case "checkboxGroup":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "items"]) &&
        checks(value.value) &&
        isArrayOf(
          value.items,
          RENDER_LIMITS.optionsPerField,
          (item): item is { name: string; label: string; description?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["name", "label", "description"]) &&
              isString(item.name, 256) &&
              isString(item.label, 512) &&
              isOptionalString(item.description, RENDER_LIMITS.textChars)
            );
          },
        )
      );
    case "radioGroup":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "items"]) &&
        isOptionalString(value.value, 512) &&
        isArrayOf(
          value.items,
          RENDER_LIMITS.optionsPerField,
          (item): item is { value: string; label: string; description?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["value", "label", "description"]) &&
              isString(item.value, 512) &&
              isString(item.label, 512) &&
              isOptionalString(item.description, RENDER_LIMITS.textChars)
            );
          },
        )
      );
    case "switchGroup":
      return (
        hasOnlyKeys(value, ["kind", "bind", "value", "variant", "items"]) &&
        checks(value.value) &&
        (value.variant === undefined || isOneOf(value.variant, ["clear", "card", "sunk"] as const)) &&
        isArrayOf(
          value.items,
          RENDER_LIMITS.optionsPerField,
          (item): item is { name: string; label?: string; description?: string } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["name", "label", "description"]) &&
              isString(item.name, 256) &&
              isOptionalString(item.label, 512) &&
              isOptionalString(item.description, RENDER_LIMITS.textChars)
            );
          },
        )
      );
    case "chips":
    case "optionCards": {
      if (
        !hasOnlyKeys(value, ["kind", "bind", "multiple", "value", "items"]) ||
        !isBoolean(value.multiple) ||
        (value.value !== undefined &&
          !(value.multiple
            ? isArrayOf(value.value, RENDER_LIMITS.optionsPerField, (item): item is string => isString(item, 512))
            : isString(value.value, 512)))
      )
        return false;
      if (value.kind === "chips") {
        return isArrayOf(
          value.items,
          RENDER_LIMITS.optionsPerField,
          (item): item is { value: string; label: string; icon?: string; disabled?: boolean } => {
            return (
              isRecord(item) &&
              hasOnlyKeys(item, ["value", "label", "icon", "disabled"]) &&
              isString(item.value, 512) &&
              isString(item.label, 512) &&
              isOptionalString(item.icon, 128) &&
              (item.disabled === undefined || isBoolean(item.disabled))
            );
          },
        );
      }
      return isArrayOf(
        value.items,
        RENDER_LIMITS.optionsPerField,
        (item): item is { value: string; title: string; subtitle?: string; top?: InlineRun; disabled?: boolean } => {
          return (
            isRecord(item) &&
            hasOnlyKeys(item, ["value", "title", "subtitle", "top", "disabled"]) &&
            isString(item.value, 512) &&
            isString(item.title, 512) &&
            isOptionalString(item.subtitle, 512) &&
            (item.top === undefined || isInlineRun(item.top)) &&
            (item.disabled === undefined || isBoolean(item.disabled))
          );
        },
      );
    }
    case "editableTable":
      return (
        hasOnlyKeys(value, ["kind", "bind", "columns", "rows"]) &&
        isArrayOf(
          value.columns,
          RENDER_LIMITS.tableColumns,
          (
            column,
          ): column is {
            key: string;
            header: string;
            type: "text" | "number" | "date" | "select" | "url";
            width?: number;
            options?: { value: string; label: string }[];
          } => {
            return (
              isRecord(column) &&
              hasOnlyKeys(column, ["key", "header", "type", "options", "width"]) &&
              (column.width === undefined ||
                (isFiniteNumber(column.width) && column.width >= 48 && column.width <= 320)) &&
              isString(column.key, 256) &&
              isString(column.header, 512) &&
              isOneOf(column.type, ["text", "number", "date", "select", "url"] as const) &&
              (column.options === undefined ||
                isArrayOf(
                  column.options,
                  RENDER_LIMITS.optionsPerField,
                  (option): option is { value: string; label: string } => {
                    return (
                      isRecord(option) &&
                      hasOnlyKeys(option, ["value", "label"]) &&
                      isString(option.value, 512) &&
                      isString(option.label, 512)
                    );
                  },
                ))
            );
          },
        ) &&
        isArrayOf(value.rows, RENDER_LIMITS.tableRows, (row): row is { id: string; values: (string | number)[] } => {
          return (
            isRecord(row) &&
            hasOnlyKeys(row, ["id", "values"]) &&
            isString(row.id, 256) &&
            Array.isArray(row.values) &&
            row.values.length <= RENDER_LIMITS.tableColumns &&
            row.values.every((item) => isString(item) || isFiniteNumber(item))
          );
        })
      );
    default:
      return false;
  }
}
