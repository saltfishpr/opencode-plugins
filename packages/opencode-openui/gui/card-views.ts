import ui from "@opencode/ui";

import type { Action, SelectedItem } from "../shared/actions";
import type { ButtonNode, DisplayNode, FormNode } from "../shared/display";
import { PROTOCOL_LIMITS } from "../shared/limits";
import { runAction } from "./action-runner";
import type { CalloutTimers } from "./callouts";
import type { CardRenderCallbacks, CardRenderModel } from "./card";
import { hostIcon, iconButton, image, inline, surface, tag, toneColor } from "./card-parts";
import { chartView } from "./chart-view";
import type { FieldState } from "./field-state";
import { renderField } from "./field-view";

export interface CardViewState {
  fields: FieldState;
  callouts: CalloutTimers;
  choices: Map<string, number | string>;
  actionPending?: boolean;
}

export interface CardViewContext {
  windowCtx: WindowContext;
  view: View;
  model: CardRenderModel;
  callbacks: CardRenderCallbacks;
  state: CardViewState;
  current(): boolean;
  redraw(): void;
  prefix: string;
  t(key: string): string;
}

export function renderCardView(ctx: CardViewContext): UiNode {
  const visibleCallouts = new Map<string, () => boolean>();
  const { view, model, callbacks, state, current, redraw, prefix, t } = ctx;
  const { choices } = state;
  let hasFormInputs = false;
  const editable =
    model.interactive &&
    (model.phase === "ready" || model.phase === "pending" || (model.phase === "failed" && !!model.document)) &&
    !!callbacks.onEdit;

  function choose(path: string, value: number | string) {
    if (!current() || choices.get(path) === value) return;
    choices.set(path, value);
    redraw();
  }

  function disclosure(path: string, title: string, body: () => UiNode): UiNode {
    const open = choices.get(path) === 1;
    return ui.collapsible(
      { key: prefix + path, title, open, onToggle: view.Handler((e) => choose(path, e.open ? 1 : 0)) },
      open ? [body()] : [],
    );
  }

  function button(node: ButtonNode, path: string, owner?: FormNode, selectedItem?: SelectedItem): UiNode {
    const action = node.action;
    const key = prefix + path;
    const form = (node.variant ?? "primary") === "primary" ? owner : undefined;
    const enabled =
      !!action &&
      !node.disabled &&
      model.interactive &&
      model.phase === "ready" &&
      !!callbacks.stillCurrent &&
      !state.actionPending;
    const dataKey = path + "/omit-data";
    const offersData = action?.steps.some(
      (s) =>
        s.kind === "draft" &&
        (s.context !== undefined ||
          selectedItem ||
          form?.fields.some((f) => f.control.kind !== "input" || f.control.inputType !== "password")),
    );
    const props: UiButtonProps = {
      key,
      text: node.label,
      label: selectedItem
        ? `${node.label}: ${selectedItem.title ?? selectedItem.header ?? selectedItem.tag ?? selectedItem.id ?? selectedItem.index + 1}`
        : node.label,
      icon: node.icon && hostIcon(node.icon, node.iconCategory),
      variant:
        node.tone === "destructive"
          ? "danger"
          : node.variant === "primary"
            ? "primary"
            : node.variant === "tertiary"
              ? "ghost"
              : "neutral",
      size: node.size === "extra-small" ? "small" : node.size === "medium" ? "normal" : node.size,
      disabled: !enabled,
      onPress: enabled
        ? view.Handler(() => runAction(ctx, action, form, selectedItem, choices.get(dataKey) !== 1))
        : undefined,
    };
    const trigger =
      node.iconOnly && props.icon
        ? iconButton({ ...props, icon: props.icon, label: node.label }, node.shape)
        : ui.button(props);
    if (!offersData) return trigger;
    return ui.col({ gap: 4 }, [
      trigger,
      ui.checkbox({
        key: key + "/data",
        text: t("actions.includeData"),
        label: `${node.label}: ${t("actions.includeData")}`,
        checked: choices.get(dataKey) !== 1,
        disabled: !enabled,
        onChange: enabled
          ? view.Handler((e) => {
              if (typeof e.checked === "boolean") choose(dataKey, e.checked ? 0 : 1);
            })
          : undefined,
      }),
    ]);
  }

  type Scope = { form?: FormNode; blockAction?: Action };
  function children(nodes: DisplayNode[], path: string, scope?: Scope): UiNode[] {
    return nodes.map((node, i) => draw(node, `${path}/${i}`, scope));
  }

  function draw(node: DisplayNode, path: string, scope?: Scope): UiNode {
    const key = prefix + path;
    switch (node.kind) {
      case "card": {
        const body = children(node.children, path);
        if (node.media) body.unshift(image(node.media.src, node.media.alt, undefined, `${key}/media`));
        return ui.col({ ...surface(node.surface ?? (path === "root" ? "plain" : "card")), gap: 8 }, [
          node.layout === "horizontal" ? ui.row({ gap: 8, wrap: true }, body) : ui.col({ gap: 8 }, body),
          scope?.blockAction &&
            node.selectedItem &&
            button(
              { kind: "button", label: t("actions.useItem"), action: scope.blockAction },
              `${path}/select`,
              undefined,
              node.selectedItem,
            ),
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
      case "grid": {
        const cards = children(node.children, path, { blockAction: node.action });
        const columns = node.columns ?? 2,
          gap = node.gap ?? 8;
        if (!node.responsive) return ui.row({ cols: columns, wrap: true, gap }, cards);
        const rows: UiNode[] = [];
        for (let i = 0; i < cards.length; i += columns) {
          rows.push(
            ui.row(
              { gap, wrap: true },
              cards.slice(i, i + columns).map((card) => ui.col({ w: 160, grow: 1, shrink: true }, [card])),
            ),
          );
        }
        return ui.col({ gap }, rows);
      }
      case "tabs": {
        const active = node.items.find((item) => item.id === choices.get(path)) ?? node.items[0];
        if (!active) return ui.col({});
        return ui.col({ gap: 8 }, [
          ui.row({ scrollX: true }, [
            ui.tabs({
              key,
              items: node.items.map(({ id, label }) => ({ id, label })),
              value: active.id,
              onChange: view.Handler((e) => {
                if (typeof e.value === "string" && node.items.some((item) => item.id === e.value))
                  choose(path, e.value);
              }),
            }),
          ]),
          ...children(active.children, `${path}/${active.id.replace(/~/g, "~0").replace(/\//g, "~1")}`),
        ]);
      }
      case "accordion": {
        const selected = choices.get(path);
        const active = selected === -1 ? undefined : (node.items.find((item) => item.id === selected) ?? node.items[0]);
        return ui.col(
          { gap: 4 },
          node.items.map((item) => {
            const subpath = `${path}/${item.id.replace(/~/g, "~0").replace(/\//g, "~1")}`;
            if (node.foldable === false)
              return ui.col({ gap: 4 }, [
                ui.text(item.label, { role: "heading", weight: "semibold" }),
                ...children(item.children, subpath),
              ]);
            const open = active === item;
            return ui.collapsible(
              {
                key: prefix + subpath,
                title: item.label,
                open,
                onToggle: view.Handler((e) => choose(path, e.open ? item.id : -1)),
              },
              open ? children(item.children, subpath) : [],
            );
          }),
        );
      }
      case "carousel": {
        const last = node.slides.length - 1;
        if (last < 0) return ui.col({});
        const selected = choices.get(path);
        const i = typeof selected === "number" ? Math.max(0, Math.min(last, selected)) : 0;
        const page = (n: number) => `${n + 1} / ${last + 1}`;
        return ui.col({ ...surface(node.variant), gap: node.gap ?? 8 }, [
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
          ...children(node.slides[i]!, `${path}/${i}`, { blockAction: node.action }),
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
      case "list": {
        const small = node.size === "small",
          gap = small ? 3 : 6,
          size = small ? 12 : 14;
        return ui.col(
          { role: "list", gap },
          node.items.map((item, i) =>
            ui.row({ role: "listitem", gap }, [
              node.ordered
                ? ui.text(`${i + 1}.`, { size })
                : item.image
                  ? image(item.image.src, item.image.alt, small ? 24 : 36, `${path}/${i}/image`)
                  : ui.text("•", { size }),
              ui.col({ gap: small ? 2 : 4, shrink: true }, [
                inline(item.content, undefined, `${path}/${i}/content`, size),
                item.description && inline(item.description, "muted", `${path}/${i}/desc`, size),
                item.action &&
                  button(
                    { kind: "button", label: item.actionLabel ?? t("actions.useItem"), action: item.action },
                    `${path}/${i}`,
                  ),
              ]),
            ]),
          ),
        );
      }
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
          node.items.map((item, i) => tag(item.label, item.tone, `${key}/${i}`, node.size)),
        );
      case "heading":
        return ui.col({ gap: 2 }, [
          ui.text(node.title, { role: "heading", weight: "semibold", size: node.variant === "inline" ? 14 : 17 }),
          node.subtitle && ui.text(node.subtitle, { color: "text-weak" }),
        ]);
      case "text":
        return inline(node.content, node.tone, `${key}/content`);
      case "markdown": {
        const size = node.size?.startsWith("small") ? 12 : node.size?.startsWith("large") ? 16 : 14;
        // Markdown image references and HTML have a separate resource loader. Keep them literal;
        // image components are the only card content allowed to load a resource.
        if (/!\[|<[a-z/!?]/i.test(node.text)) return ui.text(node.text, { size, selectable: true });
        const plainHeavy =
          node.size?.endsWith("-heavy") &&
          !/[\n\r`*_~\[\]<>\\]|^\s*(?:#|>|[-+*](?:\s|$)|\d+[.)]\s|---)/.test(node.text);
        return ui.col(surface(node.variant), [
          plainHeavy
            ? ui.text(node.text, { size, weight: "semibold", selectable: true })
            : ui.markdown({ source: node.text, size, lineHeight: size + 6, onLink: view.Handler(() => {}) }),
        ]);
      }
      case "callout":
        if (node.dismissBind && model.interactive && callbacks.onEdit) {
          const bind = node.dismissBind;
          visibleCallouts.set(bind, () => {
            if (!current() || !callbacks.stillCurrent?.()) return false;
            callbacks.onEdit?.(bind, false);
            return true;
          });
        }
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
        return chartView(node.chart, key, ctx);
      case "table": {
        const simple = node.rows.every((row) =>
          row.cells.every(
            (cell) =>
              Array.isArray(cell) &&
              cell.every(
                (run) => run.kind === "text" && !run.bold && !run.muted && !run.strike && !run.size && !run.tabular,
              ),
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
        if (node.fields.length) hasFormInputs = true;
        return ui.col({ role: "group", label: node.name, gap: 10 }, [
          ...node.fields.map((field, i) => renderField(ctx, node.name, field, `${path}/field/${i}`, editable)),
          ...children(node.actions, `${path}/actions`, { form: node }),
        ]);
      case "buttons":
        return node.direction === "row"
          ? ui.row({ gap: 6, wrap: true }, children(node.items, path, scope))
          : ui.col({ gap: 6 }, children(node.items, path, scope));
      case "button":
        return button(node, path, scope?.form);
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
      (hasFormInputs || model.rememberInputs) &&
        model.rememberInputs !== undefined &&
        ui.checkbox({
          key: prefix + "/remember-inputs",
          text: t("privacy.remember"),
          label: t("privacy.remember"),
          checked: !!model.rememberInputs,
          description: model.inputTransferNotice,
          disabled: !callbacks.onRemember,
          onChange: callbacks.onRemember
            ? view.Handler((e) => {
                if (current() && typeof e.checked === "boolean") callbacks.onRemember?.(e.checked);
              })
            : undefined,
        }),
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
              ui.text(model.diagnostic.slice(0, PROTOCOL_LIMITS.diagnosticChars), {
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
  state.callouts.update(model.panel, visibleCallouts);
  return model.panel ? ui.col({ h: "full", w: "full", scrollY: true, pad: 8 }, [card]) : card;
}
