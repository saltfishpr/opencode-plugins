import ui from "@opencode/ui";

import { sliderTick } from "../shared/control-rules";
import type { ControlNode, FormField } from "../shared/controls";
import type { EditableTableRow, InputValue } from "../shared/inputs";
import { RENDER_LIMITS } from "../shared/limits";
import { inline, surface } from "./card-parts";
import type { CardViewContext } from "./card-views";
import {
  createRowDraft,
  fieldValue,
  localField,
  privateInput,
  submitRowDraft,
  unchangedRow,
  updateFieldText,
  updateRowDraft,
  valueProblem,
  type DateRange,
  type Table,
} from "./field-state";

export function renderField(
  ctx: CardViewContext,
  form: string,
  field: FormField,
  path: string,
  editable: boolean,
): UiNode {
  const { state, view, model, callbacks, t, redraw } = ctx;
  const store = state.fields;
  const local = localField(store, form, field);
  const c = field.control;
  const label = field.label || (c.kind === "slider" && c.label) || field.name;
  const key = ctx.prefix + path;
  const render = {};
  local.surfaces.set(key, render);
  const secret = privateInput(c);
  const enabled = editable && (!!c.bind || secret);
  const current = () => ctx.current() && local.surfaces.get(key) === render && store.document === model.document;
  const active = () => enabled && current();
  const base = fieldValue(local, c, model.pendingInputs);
  const value = local.draft ?? base;
  const error = (local.touched && valueProblem(field, value)) || (field.issue && "fields.domain");
  const alert = (message: string) => ui.text(t(message), { role: "alert", color: "status-danger" });
  const blur = () => {
    if (ctx.current()) redraw();
  };
  const handler = (fn: (e: UiEvent) => void, allowed = true) =>
    enabled && allowed
      ? view.Handler((e) => {
          if (active()) fn(e);
        })
      : undefined;
  function button(text: string, run: () => void, allowed = true) {
    return ui.button({
      text: t(text),
      label: t(text),
      size: "small",
      disabled: !enabled || !allowed,
      onPress: handler(run, allowed),
    });
  }
  function commit(next: InputValue) {
    if (!active() || secret || !c.bind) return;
    local.touched = true;
    local.draft = undefined;
    callbacks.onEdit?.(c.bind, next);
    redraw();
  }

  function textControl(c: Extract<ControlNode, { kind: "input" | "textarea" | "datePicker" }>): UiNode {
    const range = c.kind === "datePicker" && c.mode === "range";
    const initial = (
      range ? (typeof base === "object" ? base : { start: "", end: "" }) : typeof base === "string" ? base : ""
    ) as string | DateRange;
    const read = () => local.draft ?? initial;
    const apply = () => {
      if (!active() || secret || local.draft === undefined) return;
      local.touched = true;
      const next = read();
      const problem = valueProblem(field, next);
      // Domain errors cannot be represented as an applied date. Ordinary rules gate primary submit, not edits.
      if (problem?.startsWith("fields.")) {
        redraw();
        return;
      }
      commit(next);
    };
    const discard = () => {
      if (!active()) return;
      local.draft = undefined;
      local.editors.blur();
      redraw();
    };
    const parts = range ? (["start", "end"] as const) : (["value"] as const);
    const widgets = parts.map((part) => {
      const next = read();
      const text = part === "value" ? String(next) : (next as DateRange)[part];
      const editorKey = JSON.stringify([key, part]);
      const editor = local.editors.get(ctx.ctx, editorKey, text, {
        change: enabled
          ? (updated) => {
              if (!active()) return;
              updateFieldText(local, initial, secret ? "password" : part, updated);
              redraw();
            }
          : undefined,
        cancel: secret ? undefined : discard,
        blur,
      });
      const caption = part === "value" ? label : `${label} · ${t(`fields.${part}`)}`;
      return ui.col({ gap: 2 }, [
        part !== "value" && ui.text(t(`fields.${part}`)),
        ui.field({
          key: editorKey,
          label: caption,
          editor,
          secure: secret,
          multiline: c.kind === "textarea",
          minH: c.kind === "textarea" && c.rows ? 20 * Math.max(1, Math.min(12, c.rows)) + 10 : undefined,
          placeholder: c.kind === "datePicker" ? "YYYY-MM-DD" : c.placeholder,
          invalid: !!error,
          disabled: !enabled,
          keys: secret ? undefined : ["Escape"],
          onSubmit: secret ? undefined : handler(apply),
        }),
      ]);
    });
    if (secret) widgets.push(ui.text(t("fields.private"), { color: "text-weak" }));
    else if (enabled)
      widgets.push(
        ui.row({ gap: 6, wrap: true }, [
          button("fields.apply", apply, local.draft !== undefined),
          button("fields.discard", discard, local.draft !== undefined),
          c.kind === "datePicker" &&
            button("fields.clear", () => {
              commit(range ? { start: "", end: "" } : "");
              local.editors.blur();
            }),
        ]),
      );
    return ui.col({ gap: 4 }, widgets);
  }

  function tableControl(table: Table): UiNode {
    const rows = base as EditableTableRow[];
    if (model.phase === "failed" && local.submittedRow) {
      local.row ??= local.submittedRow;
      local.submittedRow = undefined;
    }
    const draft = local.row;
    const pageSize = 25;
    const last = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
    const page = Math.min(local.page ?? 0, last);
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const widgets = [
      ui.table({
        key,
        label,
        columns: table.columns.map((col) => ({ key: `col:${col.key}`, title: col.header, width: col.width })),
        rows: visible.map((row) =>
          Object.fromEntries([
            ["id", row.id],
            ...table.columns.map((col, i) => [
              `col:${col.key}`,
              col.options?.find((o) => o.value === row.values[i])?.label ?? row.values[i],
            ]),
          ]),
        ),
        selectedKey: draft?.id,
        onRowPress: handler((e) => {
          const row =
            visible.find((r) => r.id === (e.row?.id ?? e.key)) ??
            (e.index !== undefined ? visible[e.index] : undefined);
          if (!row || local.row?.changes.size) return;
          local.row = createRowDraft(row, table.columns);
          redraw();
        }, !draft?.changes.size),
      }),
    ];
    if (last) {
      const navigate = (offset: number) => {
        const target = page + offset;
        const allowed = target >= 0 && target <= last;
        return ui.button({
          text: t(offset < 0 ? "fields.previous" : "fields.next"),
          size: "small",
          disabled: !allowed,
          onPress: allowed
            ? view.Handler(() => {
                if (current()) {
                  local.page = target;
                  redraw();
                }
              })
            : undefined,
        });
      };
      widgets.push(ui.row({ gap: 6 }, [navigate(-1), ui.text(`${page + 1} / ${last + 1}`), navigate(1)]));
    }
    if (!draft) {
      if (enabled && rows.length) widgets.push(ui.text(t("fields.selectRow"), { color: "text-weak" }));
      return ui.col({ gap: 4 }, widgets);
    }
    widgets.push(ui.text(`${t("fields.editRow")} ${draft.id}`, { weight: "medium" }));
    const row = unchangedRow(draft, rows, table.columns);
    const currentRow = () => active() && local.row === draft;
    const close = () => {
      if (!currentRow()) return;
      local.row = undefined;
      local.editors.blur();
      redraw();
    };
    if (!row) {
      widgets.push(alert("fields.rowChanged"), button("fields.discard", close));
      return ui.col({ gap: 4 }, widgets);
    }
    const save = () => {
      if (!currentRow() || !draft.changes.size || rows.length > RENDER_LIMITS.tableRows) return;
      const next = submitRowDraft(local, draft, table.columns, row, rows);
      if (!next) {
        redraw();
        return;
      }
      commit(next);
      local.editors.blur();
    };
    table.columns.forEach((col, i) => {
      const text = draft.changes.get(col.key) ?? String(row.values[i] ?? "");
      const editorKey = JSON.stringify([key, col.key]);
      const change = (next: string) => {
        if (!currentRow()) return;
        updateRowDraft(draft, col.key, row.values[i], next);
        redraw();
      };
      const err = draft.error?.key === col.key && draft.error.message;
      widgets.push(
        ui.col({ gap: 2 }, [
          ui.text(col.header),
          col.type === "select"
            ? ui.select({
                key: editorKey,
                label: col.header,
                value: text,
                options: col.options ?? [],
                disabled: !enabled,
                onChange: handler((e) => {
                  if (e.value !== undefined && col.options?.some((o) => o.value === e.value)) change(e.value);
                }),
              })
            : ui.field({
                key: editorKey,
                label: col.header,
                editor: local.editors.get(ctx.ctx, editorKey, text, { change, cancel: close, blur }),
                disabled: !enabled,
                keys: ["Escape"],
                invalid: !!err,
                onSubmit: handler(save),
              }),
          err && alert(err),
        ]),
      );
    });
    widgets.push(
      ui.row({ gap: 6 }, [button("fields.saveRow", save, !!draft.changes.size), button("fields.discard", close)]),
    );
    return ui.col({ gap: 4 }, widgets);
  }

  function control(): UiNode {
    switch (c.kind) {
      case "input":
      case "textarea":
      case "datePicker":
        return textControl(c);
      case "editableTable":
        return tableControl(c);
      case "slider": {
        const values = base as number[];
        if (!enabled) local.preview = undefined;
        return ui.col(
          { gap: 4 },
          values.map((n, i) => {
            const selected = local.preview?.handle === i ? local.preview.value : n;
            return ui.slider({
              key: `${key}/${i}`,
              label: values.length > 1 ? `${label} (${i + 1}/${values.length})` : label,
              value: Math.min(c.max, Math.max(c.min, selected)),
              min: c.min,
              max: c.max,
              step: c.step,
              showValue: true,
              disabled: !enabled,
              onChange: handler((e) => {
                const tick =
                  typeof e.numberValue === "number" ? sliderTick(e.numberValue, c.min, c.max, c.step) : undefined;
                if (tick === undefined) {
                  if (e.committed) {
                    local.preview = undefined;
                    redraw();
                  }
                  return;
                }
                const lower = values[i - 1],
                  upper = values[i + 1];
                if ((lower !== undefined && tick < lower) || (upper !== undefined && tick > upper)) {
                  local.preview = undefined;
                  redraw();
                  return;
                }
                if (e.committed) {
                  local.preview = undefined;
                  commit(values.map((old, j) => (j === i ? tick : old)));
                } else {
                  local.preview = { handle: i, value: tick };
                  redraw();
                }
              }),
            });
          }),
        );
      }
      case "select":
        return ui.select({
          key,
          label,
          options: c.options,
          minH: c.size === "small" ? 24 : c.size === "large" ? 36 : undefined,
          value: base as string | undefined,
          placeholder:
            field.issue && typeof base === "string"
              ? base
              : (c.placeholder ?? (!c.options.length ? t("fields.noOptions") : undefined)),
          disabled: !enabled || !c.options.length,
          onChange: handler((e) => {
            if (e.value !== undefined && c.options.some((o) => o.value === e.value)) commit(e.value);
          }),
        });
      case "radioGroup":
        return ui.col(
          { gap: 4 },
          c.items.length
            ? c.items.map((o) =>
                ui.radio({
                  text: o.label,
                  description: o.description,
                  checked: base === o.value,
                  disabled: !enabled,
                  onChange: handler(() => commit(o.value)),
                }),
              )
            : [ui.text(t("fields.noOptions"))],
        );
      case "checkboxGroup":
      case "switchGroup": {
        const checked = (base ?? {}) as Record<string, boolean>;
        return ui.col(
          { ...surface(c.kind === "switchGroup" ? c.variant : undefined), gap: 4 },
          c.items.map((o) => {
            const text = o.label || o.name;
            const props = {
              label: text,
              checked: !!checked[o.name],
              disabled: !enabled,
              onChange: handler((e) => {
                if (typeof e.checked === "boolean")
                  commit(
                    Object.fromEntries(
                      c.items.map((item) => [item.name, item.name === o.name ? e.checked! : !!checked[item.name]]),
                    ),
                  );
              }),
            };
            return c.kind === "checkboxGroup"
              ? ui.checkbox({ ...props, text, description: o.description })
              : ui.row({ gap: 6 }, [
                  ui.switch(props),
                  ui.col({}, [ui.text(text), o.description && ui.text(o.description)]),
                ]);
          }),
        );
      }
      case "chips":
      case "optionCards": {
        const selected = (v: string) => (Array.isArray(base) ? (base as string[]).includes(v) : base === v);
        const items = c.items.map((o, i) => {
          const text = "title" in o ? o.title : o.label;
          const props = {
            text,
            checked: selected(o.value),
            description: "subtitle" in o ? o.subtitle : undefined,
            disabled: !enabled || o.disabled,
            onChange: handler((e) => {
              if (!c.multiple) commit(o.value);
              else if (typeof e.checked === "boolean")
                commit(
                  c.items
                    .filter((item) => !item.disabled && (item.value === o.value ? e.checked : selected(item.value)))
                    .map((item) => item.value),
                );
            }, !o.disabled),
          };
          const choice = c.multiple ? ui.checkbox(props) : ui.radio(props);
          if (c.kind === "optionCards")
            return ui.col(surface("card"), ["top" in o && o.top && inline([o.top], undefined, `${key}/${i}`), choice]);
          return "icon" in o && o.icon
            ? ui.row({ gap: 4 }, [inline([{ kind: "icon", name: o.icon }], undefined, `${key}/${i}/icon`), choice])
            : choice;
        });
        if (!items.length) return ui.text(t("fields.noOptions"));
        return c.kind === "chips" ? ui.row({ gap: 4, wrap: true }, items) : ui.col({ gap: 4 }, items);
      }
    }
  }
  return ui.col({ key, role: "group", label, gap: 4 }, [
    ui.text(label, { weight: "medium" }),
    field.description && ui.text(field.description, { color: "text-weak" }),
    control(),
    field.issue && c.kind === "slider" && ui.text(c.value.join(" – "), { selectable: true, tabular: true }),
    error && alert(error),
  ]);
}
