import { isISODate, validateRules } from "../shared/control-rules";
import type { ControlNode, FormField } from "../shared/controls";
import type { CardDocument, DisplayNode } from "../shared/display";
import type { EditableTableRow, InputValue, OpenUIInputs } from "../shared/inputs";
import { RENDER_LIMITS } from "../shared/limits";
import { isWebUrl } from "../shared/url";

export type Table = Extract<ControlNode, { kind: "editableTable" }>;
export type DateRange = { start: string; end: string };
type RowDraft = {
  id: string;
  original: string;
  columns: string;
  changes: Map<string, string>;
  error?: { key: string; message: string };
};
type LocalField = {
  editors: FieldEditors;
  surfaces: Map<string, object>;
  password?: string;
  touched?: boolean;
  draft?: string | DateRange;
  row?: RowDraft;
  submittedRow?: RowDraft;
  preview?: { handle: number; value: number };
  page?: number;
};
export interface FieldState {
  controls: Map<string, LocalField>;
  document?: CardDocument;
}

export function createFieldState(): FieldState {
  return { controls: new Map() };
}

function fieldId(form: string, field: FormField) {
  const c = field.control;
  return JSON.stringify([
    form,
    field.name,
    c.bind,
    c.kind,
    c.kind === "input" ? c.inputType : c.kind === "datePicker" ? c.mode : null,
  ]);
}

export function localField(state: FieldState, form: string, field: FormField): LocalField {
  const id = fieldId(form, field);
  let local = state.controls.get(id);
  if (!local) {
    local = { editors: new FieldEditors(), surfaces: new Map() };
    state.controls.set(id, local);
  }
  return local;
}

function releaseField(state: FieldState, id: string, local: LocalField) {
  state.controls.delete(id);
  local.password = undefined;
  local.editors.clear();
  local.surfaces.clear();
  local.draft = local.row = local.submittedRow = undefined;
}

export function clearFieldState(state: FieldState) {
  for (const [id, local] of state.controls) releaseField(state, id, local);
  state.document = undefined;
}

export function syncFieldDocument(state: FieldState, document?: CardDocument) {
  if (state.document === document) return;
  state.document = document;
  if (!state.controls.size) return;
  const live = new Set<string>();
  function visit(node: DisplayNode) {
    switch (node.kind) {
      case "form":
        for (const field of node.fields) live.add(fieldId(node.name, field));
        break;
      case "card":
      case "grid":
      case "stack":
        node.children.forEach(visit);
        break;
      case "accordion":
      case "tabs":
        node.items.forEach((item) => item.children.forEach(visit));
        break;
      case "carousel":
        node.slides.forEach((slide) => slide.forEach(visit));
        break;
    }
  }
  if (document) visit(document.root);
  for (const [id, local] of state.controls) {
    if (!live.has(id)) releaseField(state, id, local);
    else {
      local.preview = undefined;
      local.submittedRow = undefined;
    }
  }
}

export function hasDirtyFields(state: FieldState): boolean {
  for (const local of state.controls.values())
    if (local.draft !== undefined || local.row?.changes.size || local.preview) return true;
  return false;
}

export function privateInput(c: ControlNode) {
  return c.kind === "input" && c.inputType === "password";
}

export function fieldValue(local: LocalField, c: ControlNode, pendingInputs?: OpenUIInputs) {
  if (privateInput(c)) return local.password ?? "";
  const desired = c.bind ? pendingInputs?.[c.bind] : undefined;
  return desired ?? (c.kind === "editableTable" ? c.rows : c.value);
}

export function updateFieldText(
  local: LocalField,
  initial: string | DateRange,
  part: "value" | "password" | "start" | "end",
  text: string,
) {
  local.touched = true;
  if (part === "password") {
    local.password = text;
    return;
  }
  const draft = part === "value" ? text : { ...((local.draft ?? initial) as DateRange), [part]: text };
  const same =
    typeof draft === "string"
      ? draft === initial
      : typeof initial === "object" && draft.start === initial.start && draft.end === initial.end;
  local.draft = same ? undefined : draft;
}

export function valueProblem(field: FormField, value: InputValue | undefined): string | undefined {
  const c = field.control;
  if (typeof value === "string" && value.length > RENDER_LIMITS.textChars) return "fields.tooLong";
  if (c.kind === "datePicker") {
    if (c.mode === "range" && value !== undefined && value !== "") {
      const range = value as DateRange;
      if (range.start || range.end) {
        if (!isISODate(range.start) || !isISODate(range.end)) return "fields.date";
        if (range.start > range.end) return "fields.dateOrder";
      }
    } else if (value && (typeof value !== "string" || !isISODate(value))) return "fields.date";
  }
  const rule = validateRules(field.rules, value);
  return rule && `rules.${rule}`;
}

export function reviewForm(
  form: Extract<DisplayNode, { kind: "form" }>,
  state: FieldState,
): { valid: boolean; fields: Record<string, unknown> } {
  const entries: [string, unknown][] = [];
  let valid = true;
  for (const field of form.fields) {
    const local = localField(state, form.name, field);
    const value = fieldValue(local, field.control);
    local.touched = true;
    if (field.issue || local.draft !== undefined || local.row?.changes.size || valueProblem(field, value))
      valid = false;
    if (!privateInput(field.control)) entries.push([field.name, value ?? null]);
  }
  return { valid, fields: Object.fromEntries(entries) };
}

export function createRowDraft(row: EditableTableRow, columns: Table["columns"]): RowDraft {
  return { id: row.id, original: JSON.stringify(row.values), columns: JSON.stringify(columns), changes: new Map() };
}

export function unchangedRow(draft: RowDraft, rows: EditableTableRow[], columns: Table["columns"]) {
  const row = rows.find((r) => r.id === draft.id);
  if (row && draft.original === JSON.stringify(row.values) && draft.columns === JSON.stringify(columns)) return row;
}

export function updateRowDraft(draft: RowDraft, key: string, original: string | number | undefined, text: string) {
  if (String(original ?? "") === text) draft.changes.delete(key);
  else draft.changes.set(key, text);
  draft.error = undefined;
}

export function submitRowDraft(
  local: LocalField,
  draft: RowDraft,
  columns: Table["columns"],
  row: EditableTableRow,
  rows: EditableTableRow[],
) {
  const values: (string | number)[] = [];
  for (const [i, col] of columns.entries()) {
    const parsed = tableCell(col, draft.changes.get(col.key) ?? String(row.values[i] ?? ""));
    if ("message" in parsed) {
      draft.error = { key: col.key, message: parsed.message };
      return;
    }
    values.push(parsed.value);
  }
  local.submittedRow = draft;
  local.row = undefined;
  return rows.map((r) => (r.id === row.id ? { ...r, values } : r));
}

function tableCell(column: Table["columns"][number], text: string): { value: string | number } | { message: string } {
  if (text.length > RENDER_LIMITS.textChars) return { message: "fields.tooLong" };
  switch (column.type) {
    case "number": {
      return validateRules({ required: true, numeric: true }, text)
        ? { message: "rules.numeric" }
        : { value: Number(text) };
    }
    case "date":
      if (!isISODate(text)) return { message: "fields.date" };
      break;
    case "url":
      if (!isWebUrl(text)) return { message: "rules.url" };
      break;
    case "select":
      if (!column.options?.some((o) => o.value === text)) return { message: "fields.domain" };
      break;
  }
  return { value: text };
}

type EditorCallbacks = {
  change?: (text: string) => void;
  cancel?: () => void;
  blur?: () => void;
};

type EditorSlot = { editor: Editor; connections: Connection[]; callbacks: EditorCallbacks };

class FieldEditors {
  private readonly slots = new Map<string, EditorSlot>();

  get(ctx: WindowContext, key: string, text: string, callbacks: EditorCallbacks): Editor {
    let slot = this.slots.get(key);
    if (!slot) {
      const editor = ctx.CreateEditor("");
      editor.SetText(text);
      const entry: EditorSlot = { editor, connections: [], callbacks: {} };
      entry.connections.push(
        editor.Changed.Connect((value) => entry.callbacks.change?.(value)),
        editor.KeyPressed.Connect((key) => {
          if (key === "Escape") entry.callbacks.cancel?.();
        }),
        editor.FocusChanged.Connect((focused) => {
          if (!focused) entry.callbacks.blur?.();
        }),
      );
      this.slots.set(key, entry);
      slot = entry;
    } else if (!slot.editor.Focused() && slot.editor.Text() !== text) {
      slot.callbacks.change = undefined;
      slot.editor.SetText(text);
    }
    slot.callbacks = callbacks;
    return slot.editor;
  }

  blur() {
    for (const { editor } of this.slots.values()) editor.Blur();
  }

  clear() {
    for (const slot of this.slots.values()) {
      for (const connection of slot.connections) connection.Disconnect();
      slot.editor.Blur();
      slot.editor.SetText("");
      slot.callbacks = {};
    }
    this.slots.clear();
  }
}
