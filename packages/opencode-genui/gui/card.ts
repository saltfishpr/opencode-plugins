import ui from "@opencode/ui";

import { computeDerived, type GenuiAction, type GenuiField, type GenuiSpec, type GenuiValues } from "../src/schema";

interface CardOptions {
  spec: GenuiSpec;
  values: GenuiValues;
  panel: boolean;
  embed?: string;
  feedback?: string;
  notice?: string;
  open?: () => void;
  edit?: (field: GenuiField, value: number | string) => void;
  insert?: (action: GenuiAction) => void;
}

export function renderCard(view: View, i18n: I18nService, options: CardOptions): UiNode {
  const { spec, values, panel, edit, insert } = options;
  const { metrics, status } = computeDerived(spec, values);
  const header = ui.row({ w: "full", gap: 8 }, [
    ui.text(spec.title, { grow: 1, wrap: true, role: "heading", color: "text-strong" }),
    options.open &&
      ui.button({
        text: i18n.T("buttons.open"),
        label: i18n.T("buttons.open"),
        size: "small",
        onPress: view.Handler(options.open),
      }),
  ]);
  const body = ui.col({ w: "full", gap: 8, grow: panel ? 1 : undefined, scrollY: panel }, [
    spec.summary && ui.text(spec.summary, { color: "text-base", wrap: true }),
    options.notice && ui.text(options.notice, { color: "text-weak", role: "status", wrap: true }),
    ...metrics.map((metric) =>
      ui.row({ w: "full", gap: 8 }, [
        ui.text(metric.label, { grow: 1, wrap: true, color: "text-weak" }),
        ui.text(metric.text, { color: "text-strong" }),
      ]),
    ),
    status &&
      ui.frame(
        {
          w: "full",
          pad: 8,
          radius: 6,
          fill: "surface-2",
          role: "status",
          borderWidth: 1,
          border: status.tone === "neutral" ? "border-weak" : `status-${status.tone}`,
        },
        [ui.text(status.text, { color: "text-base", wrap: true })],
      ),
    ...spec.fields.map((field) => {
      const value = values[field.id];
      const label =
        field.kind === "slider" && field.unit
          ? i18n.T("fields.withUnit", { label: field.label, unit: field.unit })
          : field.label;
      return ui.col({ key: field.id, gap: 4, w: "full" }, [
        ui.text(label, { color: "text-base", wrap: true }),
        field.kind === "slider"
          ? ui.slider({
              label,
              w: "full",
              min: field.min,
              max: field.max,
              step: field.step ?? 1,
              value: typeof value === "number" ? value : field.value,
              showValue: true,
              disabled: !edit,
              onChange:
                edit &&
                view.Handler((ev) => {
                  if (typeof ev.numberValue === "number") edit(field, ev.numberValue);
                }),
            })
          : ui.select({
              label,
              w: "full",
              options: field.options.map((option) => ({ value: option.value, label: option.label })),
              value: typeof value === "string" ? value : field.value,
              disabled: !edit,
              onChange:
                edit &&
                view.Handler((ev) => {
                  if (typeof ev.value === "string") edit(field, ev.value);
                }),
            }),
      ]);
    }),
    spec.canvas &&
      (options.embed
        ? ui.embed({ key: options.embed, embed: options.embed, w: "full", h: 180, radius: 8, label: spec.canvas.alt })
        : ui.text(spec.canvas.alt, { color: "text-weak", wrap: true })),
  ]);
  const footer = ui.col({ w: "full", gap: 4 }, [
    ...spec.actions.map((action) =>
      ui.button({
        text: action.label,
        label: action.label,
        variant: "primary",
        disabled: !insert,
        onPress: insert && view.Handler(() => insert(action)),
      }),
    ),
    options.feedback && ui.text(options.feedback, { role: "alert", color: "text-base", wrap: true }),
  ]);
  return ui.col(
    {
      w: "full",
      h: panel ? "full" : undefined,
      pad: 12,
      gap: 8,
      radius: 10,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
    },
    [header, body, footer],
  );
}
