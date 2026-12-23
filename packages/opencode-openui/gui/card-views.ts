import ui from "@opencode/ui";

import { DISPLAY_LIMITS, type ButtonNode, type DisplayNode, type FormField } from "../shared/display";
import type { CardRenderCallbacks, CardRenderModel } from "./card";
import { chartView, image, inline, surface, tag, toneColor } from "./card-parts";

export interface CardViewState {
  choices: Map<string, number>;
  previews: Map<string, number>;
  copied?: string;
  copyError?: string;
  copyTimer?: TaskHandle;
}

export interface CardViewContext {
  view: View;
  model: CardRenderModel;
  callbacks: CardRenderCallbacks;
  state: CardViewState;
  current(): boolean;
  redraw(): void;
  prefix: string;
  t(key: string): string;
  system: { CopyText(text: string): void } | undefined;
}

export function clearCopyTimer(state: CardViewState) {
  state.copyTimer?.cancel();
  state.copyTimer = undefined;
}

export function renderCardView(ctx: CardViewContext): UiNode {
  const { view, model, callbacks, state, current, redraw, prefix, t, system } = ctx;
  const { choices, previews } = state;
  const editable =
    model.interactive &&
    (model.phase === "ready" || model.phase === "pending" || (model.phase === "failed" && !!model.document)) &&
    !!callbacks.onEdit;
  if (!editable) previews.clear();

  function choose(path: string, index: number) {
    if (!current() || choices.get(path) === index) return;
    choices.set(path, index);
    redraw();
  }

  function disclosure(path: string, title: string, body: () => UiNode): UiNode {
    const open = choices.get(path) === 1;
    return ui.collapsible(
      { key: prefix + path, title, open, onToggle: view.Handler((e) => choose(path, e.open ? 1 : 0)) },
      open ? [body()] : [],
    );
  }

  function button(node: ButtonNode, path: string): UiNode {
    const action = node.action;
    const key = prefix + path;
    const props: UiButtonProps = {
      key,
      text: node.label,
      label: node.label,
      icon: node.icon,
      variant:
        node.tone === "destructive"
          ? "danger"
          : node.variant === "primary"
            ? "primary"
            : node.variant === "tertiary"
              ? "ghost"
              : "neutral",
      size: node.size === "extra-small" ? "small" : node.size === "medium" ? "normal" : node.size,
      disabled: true,
    };
    const trigger =
      node.iconOnly && node.icon ? ui.iconButton({ ...props, icon: node.icon, label: node.label }) : ui.button(props);
    if (!action) return trigger;
    if (!system) return ui.text(action.text, { key: key + "/preview", selectable: true });
    const copied = state.copied === path;
    const ready = model.phase === "ready";
    const copy = () => {
      if (!current() || model.phase !== "ready") return;
      try {
        system.CopyText(action.text);
        clearCopyTimer(state);
        state.copied = path;
        state.copyError = undefined;
        const timer = task.delay(1.6, () => {
          if (state.copyTimer !== timer) return;
          state.copyTimer = undefined;
          if (!current() || state.copied !== path) return;
          state.copied = undefined;
          redraw();
        });
        state.copyTimer = timer;
        redraw();
      } catch {
        state.copied = undefined;
        state.copyError = path;
        redraw();
      }
    };
    return ui.col({ key: key + "/draft", gap: 6, minW: 0 }, [
      ui.text(action.text, { key: key + "/preview", selectable: true }),
      ui.row({ key: key + "/actions", gap: 8, align: "center", wrap: true }, [
        ui.button({
          key: key + "/copy",
          text: copied ? t("buttons.copied") : t("buttons.copyDraft"),
          label: copied ? t("buttons.copied") : t("buttons.copyDraft"),
          icon: copied ? "check" : "copy",
          variant: "neutral",
          size: "small",
          disabled: !ready,
          onPress: ready ? view.Handler(copy) : undefined,
        }),
        state.copyError === path &&
          ui.text(t("errors.copyDraft"), { key: key + "/copy-error", color: "text-weak", size: 12 }),
      ]),
    ]);
  }

  function fieldView(field: FormField, path: string): UiNode {
    const c = field.control;
    const label = field.label || field.name;
    const bind = c.bind;
    const enabled = editable && !!bind;
    const desired = bind ? model.pendingInputs?.[bind] : undefined;
    const key = prefix + path;
    function control(): UiNode {
      switch (c.kind) {
        case "slider": {
          const initial = c.value[0];
          if (initial === undefined || c.value.length !== 1)
            return ui.text(c.value.join(" – "), { label, tabular: true });
          const local = `${path}:${bind}`;
          return ui.slider({
            key,
            label,
            value: previews.get(local) ?? (Array.isArray(desired) ? desired[0] : initial),
            min: c.min,
            max: c.max,
            step: c.step,
            showValue: true,
            disabled: !enabled,
            onChange: enabled
              ? view.Handler((e) => {
                  if (!current() || typeof e.numberValue !== "number" || !Number.isFinite(e.numberValue)) return;
                  if (e.committed === true) {
                    previews.delete(local);
                    callbacks.onEdit?.(bind, [e.numberValue]);
                  } else {
                    previews.set(local, e.numberValue);
                  }
                  redraw();
                })
              : undefined,
          });
        }
        case "select":
          return ui.select({
            key,
            label,
            options: c.options,
            value: typeof desired === "string" ? desired : c.value,
            placeholder: c.placeholder,
            disabled: !enabled,
            onChange: enabled
              ? view.Handler((e) => {
                  if (current() && typeof e.value === "string" && c.options.some((o) => o.value === e.value))
                    callbacks.onEdit?.(bind, e.value);
                })
              : undefined,
          });
        case "input":
          return ui.text(c.inputType === "password" && c.value ? "••••••" : (c.value ?? c.placeholder ?? ""), {
            label,
          });
        case "textarea":
          return ui.text(c.value ?? c.placeholder ?? "", { label, selectable: true });
        case "datePicker":
          return ui.text(typeof c.value === "object" ? `${c.value.start} – ${c.value.end}` : (c.value ?? ""), {
            label,
          });
        case "radioGroup":
          return ui.col(
            { gap: 4 },
            c.items.map((o) =>
              ui.radio({ text: o.label, description: o.description, checked: c.value === o.value, disabled: true }),
            ),
          );
        case "checkboxGroup":
          return ui.col(
            { gap: 4 },
            c.items.map((o) =>
              ui.checkbox({
                text: o.label,
                description: o.description,
                checked: !!c.value?.[o.name],
                disabled: true,
              }),
            ),
          );
        case "switchGroup":
          return ui.col(
            { gap: 4 },
            c.items.map((o) =>
              ui.row({ gap: 6 }, [
                ui.switch({ label: o.label || o.name, checked: !!c.value?.[o.name], disabled: true }),
                ui.col({}, [ui.text(o.label || o.name), o.description && ui.text(o.description)]),
              ]),
            ),
          );
        case "chips":
        case "optionCards": {
          const selected = (v: string) => (Array.isArray(c.value) ? c.value.includes(v) : c.value === v);
          if (c.kind === "chips")
            return ui.row(
              { gap: 4, wrap: true },
              c.items.map((o) => ui.checkbox({ text: o.label, checked: selected(o.value), disabled: true })),
            );
          return ui.col(
            { gap: 4 },
            c.items.map((o, i) =>
              ui.col(surface("card"), [
                o.top && inline([o.top], undefined, `${path}/${i}/top`),
                ui.checkbox({ text: o.title, checked: selected(o.value), description: o.subtitle, disabled: true }),
              ]),
            ),
          );
        }
        case "editableTable":
          return ui.table({
            columns: c.columns.map((col, i) => ({ key: String(i), title: col.header })),
            rows: c.rows.map((row) =>
              Object.fromEntries(
                row.values.map((v, i) => [String(i), c.columns[i]?.options?.find((o) => o.value === v)?.label ?? v]),
              ),
            ),
          });
      }
    }
    return ui.col({ gap: 4, role: "group", label }, [
      ui.text(label, { weight: "medium" }),
      field.description && ui.text(field.description, { color: "text-weak" }),
      control(),
    ]);
  }

  function children(nodes: DisplayNode[], path: string): UiNode[] {
    return nodes.map((node, i) => draw(node, `${path}/${i}`));
  }

  function draw(node: DisplayNode, path: string): UiNode {
    const key = prefix + path;
    switch (node.kind) {
      case "card": {
        const body = children(node.children, path);
        if (node.media) body.unshift(image(node.media.src, node.media.alt, undefined, `${key}/media`));
        return ui.col({ ...surface(node.surface ?? (path === "root" ? "plain" : "card")), gap: 8 }, [
          node.layout === "horizontal" ? ui.row({ gap: 8, wrap: true }, body) : ui.col({ gap: 8 }, body),
          ...(node.sources ?? []).map((s) =>
            ui.text([s.title, s.sourceName, s.url].filter(Boolean).join(" · "), {
              color: "text-weak",
              selectable: true,
              size: 12,
            }),
          ),
        ]);
      }
      case "stack": {
        const gap = node.gap === "small" ? 4 : node.gap === "large" ? 16 : 8;
        return node.direction === "horizontal"
          ? ui.row({ gap, wrap: true }, children(node.children, path))
          : ui.col({ gap }, children(node.children, path));
      }
      case "grid":
        return ui.row({ cols: node.columns ?? 2, wrap: true, gap: 8 }, children(node.children, path));
      case "tabs": {
        const i = choices.get(path) ?? 0;
        const index = node.items[i] ? i : 0;
        const active = node.items[index];
        if (!active) return ui.col({});
        return ui.col({ gap: 8 }, [
          ui.row({ scrollX: true }, [
            ui.tabs({
              key,
              items: node.items.map((item, j) => ({ id: String(j), label: item.label })),
              value: String(index),
              onChange: view.Handler((e) => {
                if (e.value !== undefined && node.items[Number(e.value)]) choose(path, Number(e.value));
              }),
            }),
          ]),
          ...children(active.children, `${path}/${index}`),
        ]);
      }
      case "accordion":
        return ui.col(
          { gap: 4 },
          node.items.map((item, i) => {
            const subpath = `${path}/${i}`;
            if (node.foldable === false)
              return ui.col({ gap: 4 }, [
                ui.text(item.label, { role: "heading", weight: "semibold" }),
                ...children(item.children, subpath),
              ]);
            const open = (choices.get(path) ?? 0) === i;
            return ui.collapsible(
              {
                key: prefix + subpath,
                title: item.label,
                open,
                onToggle: view.Handler((e) => choose(path, e.open ? i : -1)),
              },
              open ? children(item.children, subpath) : [],
            );
          }),
        );
      case "carousel": {
        const last = node.slides.length - 1;
        if (last < 0) return ui.col({});
        const i = Math.min(last, choices.get(path) ?? 0);
        const page = (n: number) => `${n + 1} / ${last + 1}`;
        return ui.col({ ...surface(node.variant), gap: 8 }, [
          ui.row({ align: "center", gap: 8 }, [
            ui.iconButton({
              icon: "chevron-left",
              label: page(Math.max(0, i - 1)),
              disabled: i === 0,
              onPress: view.Handler(() => choose(path, Math.max(0, i - 1))),
            }),
            ui.text(page(i), { role: "status" }),
            ui.iconButton({
              icon: "chevron-right",
              label: page(Math.min(last, i + 1)),
              disabled: i === last,
              onPress: view.Handler(() => choose(path, Math.min(last, i + 1))),
            }),
          ]),
          ...children(node.slides[i]!, `${path}/${i}`),
        ]);
      }
      case "steps":
        return ui.col(
          { role: "list", gap: 6 },
          node.items.map((item, i) =>
            ui.col({ role: "listitem" }, [
              ui.text(
                `${item.status === "done" ? "✓ " : item.status === "current" ? "→ " : ""}${i + 1}. ${item.label}`,
                { weight: item.status === "current" ? "bold" : "regular" },
              ),
              item.description && ui.text(item.description, { color: "text-weak" }),
            ]),
          ),
        );
      case "list":
        return ui.col(
          { role: "list", gap: 6 },
          node.items.map((item, i) =>
            ui.row({ role: "listitem", gap: 6 }, [
              ui.text(node.ordered ? `${i + 1}.` : "•"),
              ui.col({ gap: 4, shrink: true }, [
                inline(item.content, undefined, `${path}/${i}/content`),
                item.description && inline(item.description, "muted", `${path}/${i}/desc`),
                item.action && button({ kind: "button", label: item.action.text, action: item.action }, `${path}/${i}`),
              ]),
            ]),
          ),
        );
      case "followUps":
        return ui.col(
          { gap: 6 },
          node.items.map((item, i) => button({ kind: "button", ...item }, `${path}/${i}`)),
        );
      case "keyValues":
        return ui.col({ gap: node.size === "small" ? 3 : 6 }, [
          node.header && inline(node.header, "strong", `${key}/header`),
          ...node.rows.map((row, i) =>
            ui.row({ justify: "between", gap: 8, wrap: true }, [
              inline(row.left, undefined, `${key}/row/${i}/left`),
              inline(row.right, undefined, `${key}/row/${i}/right`),
            ]),
          ),
          node.footer && inline(node.footer, "muted", `${key}/footer`),
        ]);
      case "tags":
        return ui.row(
          { wrap: true, gap: 4 },
          node.items.map((item, i) => tag(item.label, item.tone, `${key}/${i}`)),
        );
      case "heading":
        return ui.col({ gap: 2 }, [
          ui.text(node.title, { role: "heading", weight: "semibold", size: node.variant === "inline" ? 14 : 17 }),
          node.subtitle && ui.text(node.subtitle, { color: "text-weak" }),
        ]);
      case "text":
        return inline(node.content, node.tone, `${key}/content`);
      case "markdown":
        return ui.col(surface(node.variant), [ui.markdown({ source: node.text, onLink: view.Handler(() => {}) })]);
      case "callout":
        return ui.col(
          {
            pad: 8,
            gap: 3,
            radius: 6,
            border: toneColor[node.tone],
            fill: "bg-weak",
            role: node.tone === "error" ? "alert" : "status",
          },
          [
            node.title && ui.text(node.title, { weight: "semibold", color: toneColor[node.tone] }),
            node.description && ui.text(node.description),
          ],
        );
      case "code":
        return ui.code({ content: node.code, language: node.language });
      case "image":
        return image(node.src, node.alt, node.layout === "inline" ? 42 : undefined);
      case "gallery":
        return ui.row(
          { wrap: true, gap: 8 },
          node.images.map((img, i) =>
            ui.col({ gap: 2, maxW: 144 }, [
              image(img.src, img.alt || img.details || img.src, 120, `${key}/${i}`),
              img.details && ui.text(img.details),
            ]),
          ),
        );
      case "separator":
        return ui.divider({ vertical: node.orientation === "vertical", role: node.decorative ? "none" : undefined });
      case "chart":
        return view.Memo(key, JSON.stringify([view.dark, node.chart]), () => chartView(node.chart, key))!;
      case "table": {
        const simple = node.rows.every((row) =>
          row.cells.every(
            (cell) =>
              Array.isArray(cell) && cell.every((run) => run.kind === "text" && !run.bold && !run.muted && !run.strike),
          ),
        );
        if (simple)
          return ui.table({
            key,
            columns: node.columns.map((c, i) => ({ key: String(i), title: c.label, align: c.align })),
            rows: node.rows.map((row) =>
              Object.fromEntries(
                row.cells.map((cell, i) => [
                  String(i),
                  Array.isArray(cell) ? cell.map((run) => (run.kind === "text" ? run.text : "")).join("") : "",
                ]),
              ),
            ),
          });
        const width = 140;
        return ui.row({ scrollX: true }, [
          ui.col({ gap: 6 }, [
            ui.row(
              {},
              node.columns.map((c) => ui.text(c.label, { w: width, weight: "semibold", textAlign: c.align })),
            ),
            ...node.rows.map((row, r) =>
              ui.row(
                {},
                row.cells.map((cell, i) =>
                  ui.col({ w: width, align: node.columns[i]?.align ?? "start", pr: 4 }, [
                    Array.isArray(cell)
                      ? inline(cell, undefined, `${path}/${r}/${i}`)
                      : button(cell, `${path}/${r}/${i}`),
                  ]),
                ),
              ),
            ),
          ]),
        ]);
      }
      case "form":
        return ui.col({ role: "group", label: node.name, gap: 10 }, [
          ...node.fields.map((field, i) => fieldView(field, `${path}/field/${i}`)),
          ...children(node.actions, `${path}/actions`),
        ]);
      case "buttons":
        return node.direction === "row"
          ? ui.row({ gap: 6, wrap: true }, children(node.items, path))
          : ui.col({ gap: 6 }, children(node.items, path));
      case "button":
        return button(node, path);
    }
  }

  const failed = model.phase === "failed";
  const loading = !failed && !model.document;
  const openPanel = model.interactive && !!model.document && !model.panel;
  const openLabel = t("buttons.open");
  const details = failed && (model.diagnostic || model.source);
  const card = ui.col(
    { ...surface("card"), hoverGroup: true, gap: 8, pr: openPanel ? 36 : 10, focusable: openPanel, minW: 0 },
    [
      loading && ui.loader({ key: prefix + "/loading", size: 14, label: t("placeholder.loading") }),
      model.document && draw(model.document.root, "root"),
      failed &&
        ui.text(model.notice || t("openui.failed"), {
          key: prefix + "/notice",
          role: "alert",
          color: "status-danger",
        }),
      details &&
        disclosure("details", t("buttons.details"), () =>
          ui.col({ gap: 6, minW: 0 }, [
            model.diagnostic &&
              ui.text(model.diagnostic.slice(0, DISPLAY_LIMITS.diagnosticChars), {
                key: prefix + "/diagnostic",
                mono: true,
                selectable: true,
                color: "text-weak",
              }),
            model.source && ui.code({ language: "openui", content: model.source }),
          ]),
        ),
      failed &&
        callbacks.onRestore &&
        ui.button({
          key: prefix + "/restore",
          text: t("buttons.restoreDefaults"),
          variant: "neutral",
          size: "small",
          onPress: view.Handler(() => {
            if (current()) callbacks.onRestore?.();
          }),
        }),
      openPanel &&
        ui.box({ key: prefix + "/open", pin: { top: 4, right: 4 }, revealOnHover: true }, [
          ui.iconButton({
            key: prefix + "/open-button",
            icon: "open-file",
            label: openLabel,
            help: openLabel,
            disabled: !callbacks.onOpenPanel,
            onPress: view.Handler(() => {
              if (current() && model.interactive && !model.panel) callbacks.onOpenPanel?.();
            }),
          }),
        ]),
    ],
  );
  return model.panel ? ui.col({ h: "full", w: "full", scrollY: true, pad: 8 }, [card]) : card;
}
