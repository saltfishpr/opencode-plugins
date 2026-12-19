import { renderServerSwitcher, type ServerSelection } from "@saltfishpr/opencode-shared-gui";

import {
  INHERIT_PARENT,
  isBudget,
  LIST_ROLE_KEYS,
  modelBase,
  SINGLE_ROLE_KEYS,
  splitModelSpec,
  type AvailableModel,
  type Budget,
  type RoleConfig,
  type SettingsView,
} from "./shared";
import { hasRoleEdits, type PstackState, type ServerForm } from "./state";

const ui = require("@opencode/ui");

const BUDGETS = ["large", "medium", "small"] as const satisfies readonly Budget[];
const ALL_ROLE_KEYS = [...SINGLE_ROLE_KEYS, ...LIST_ROLE_KEYS] as const;
type RoleKey = (typeof ALL_ROLE_KEYS)[number];

type ModelCatalog = ReturnType<typeof buildCatalog>;

function buildCatalog(I18n: I18nService, source: readonly AvailableModel[], localeId: string) {
  const models = [...source].sort((a, b) => {
    const providerCmp = a.providerID.localeCompare(b.providerID);
    if (providerCmp !== 0) return providerCmp;
    return (a.name || a.modelID).localeCompare(b.name || b.modelID);
  });
  const byBase = new Map<string, AvailableModel>();
  const options: UiSelectOption[] = [{ value: INHERIT_PARENT, label: I18n.T("model.inheritParent") }];
  for (const model of models) {
    const value = modelBase(model);
    byBase.set(value, model);
    options.push({ value, label: formatModelLabel(model) });
  }
  return { source, localeId, byBase, options };
}

function roleEntryId(role: RoleKey): string {
  return `pstack-role-${role.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
}

function roleSearchKeywords(role: RoleKey): string {
  return `pstack model ${role.replace(/,\s*/g, " ")}`;
}

const PAGE_COL_STYLE = Object.freeze({
  w: "full",
  gap: 32,
} as const);

const SECTION_COL_STYLE = Object.freeze({
  w: "full",
  gap: 16,
} as const);

const STATUS_ROW_STYLE = Object.freeze({
  w: "full",
  py: 16,
  gap: 12,
  align: "center",
  role: "status",
} as const);

const LOAD_ERROR_ROW_STYLE = Object.freeze({
  w: "full",
  gap: 12,
  align: "center",
} as const);

const OVERVIEW_ROW_STYLE = Object.freeze({
  w: "full",
  py: 20,
  gap: 16,
  align: "center",
  justify: "between",
} as const);

const OVERVIEW_LEFT_STYLE = Object.freeze({
  grow: 1,
  shrink: true,
  minW: 0,
  gap: 4,
} as const);

const CONTROLS_ROW_STYLE = Object.freeze({
  gap: 12,
  align: "center",
  justify: "end",
  wrap: true,
} as const);

const WARN_BANNER_STYLE = Object.freeze({
  direction: "row",
  w: "full",
  px: 12,
  py: 10,
  gap: 12,
  align: "start",
  radius: 6,
  fill: "status-warning-bg",
  border: "status-warning",
  borderWidth: 1,
  role: "alert",
} as const);

const WARN_ICON_STYLE = Object.freeze({
  size: 14,
  color: "status-warning",
  mt: 1,
  shrink: false,
} as const);

const WARN_TEXT_COL_STYLE = Object.freeze({
  grow: 1,
  shrink: true,
  minW: 0,
  gap: 2,
} as const);

const PANEL_BLOCK_STYLE = Object.freeze({
  w: "full",
  pb: 16,
} as const);

const PANEL_ENTRIES_STYLE = Object.freeze({
  w: "full",
  gap: 12,
} as const);

const PANEL_ITEM_FRAME_STYLE = Object.freeze({
  direction: "row",
  w: "full",
  px: 8,
  py: 6,
  gap: 12,
  align: "center",
  justify: "between",
  radius: 6,
  fill: "surface-2",
  border: "border-weak",
  borderWidth: 1,
} as const);

const PANEL_ITEM_LEFT_STYLE = Object.freeze({
  grow: 1,
  shrink: true,
  minW: 0,
  gap: 12,
  align: "center",
  wrap: true,
} as const);

const PANEL_ITEM_ACTIONS_STYLE = Object.freeze({
  gap: 2,
  align: "center",
  shrink: false,
} as const);

const MUTED = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 20,
  color: "text-muted",
  wrap: true,
} as const);

const ROW_TITLE = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 16,
  tracking: -0.04,
  color: "text-chrome",
  noWrap: true,
} as const);

const META_TEXT = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "text-muted",
  tabular: true,
  noWrap: true,
} as const);

const WARN_TITLE = Object.freeze({
  size: 12,
  weight: "medium",
  lineHeight: 16,
  color: "status-warning",
  wrap: true,
} as const);

const WARN_DESC = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "status-warning",
  wrap: true,
} as const);

const EMPTY_TEXT = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "text-faint",
  wrap: true,
} as const);

const ERROR_TEXT = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "status-danger",
  role: "alert",
  wrap: true,
} as const);

const DEFAULT_VARIANT_VALUE = "__default__";

const MODEL_CONTROLS_END_STYLE = Object.freeze({
  gap: 12,
  align: "center",
  justify: "end",
  wrap: true,
  shrink: true,
  minW: 0,
} as const);

const MODEL_CONTROLS_START_STYLE = Object.freeze({
  gap: 12,
  align: "center",
  justify: "start",
  wrap: true,
  shrink: true,
  minW: 0,
} as const);

const MODEL_WARN_ICON_STYLE = Object.freeze({
  size: 14,
  color: "status-warning",
  shrink: false,
  helpSide: "top",
} as const);

function formatModelLabel(model: Pick<AvailableModel, "providerID" | "modelID" | "name">): string {
  const display = model.name.trim() || model.modelID;
  return `${display} (${model.providerID})`;
}

function joinModelSpec(base: string, variant: string | undefined): string {
  if (base === INHERIT_PARENT) return INHERIT_PARENT;
  if (!variant || variant === DEFAULT_VARIANT_VALUE) return base;
  return `${base}#${variant}`;
}

function renderModelSpecControls(
  I18n: I18nService,
  view: View,
  keyPrefix: string,
  roleLabel: string,
  spec: string,
  catalog: ModelCatalog,
  disabled: boolean,
  onChange: (nextSpec: string) => void,
  alignEnd: boolean,
): UiNode {
  const parsed = splitModelSpec(spec);
  const matchedModel = catalog.byBase.get(parsed.base);
  const isUnavailableModel = parsed.base !== INHERIT_PARENT && matchedModel === undefined;

  let modelOptions = catalog.options;
  if (isUnavailableModel) {
    const raw = parsed.variant ? `${parsed.base}#${parsed.variant}` : parsed.base;
    modelOptions = [...modelOptions];
    modelOptions.splice(1, 0, {
      value: parsed.base,
      label: I18n.T("model.unavailableOption", { model: raw }),
    });
  }

  const variantOptions: UiSelectOption[] = [];
  if (matchedModel !== undefined) {
    const currentVariant = parsed.variant;
    const hasKnownVariant = currentVariant !== undefined && matchedModel.variants.includes(currentVariant);
    if (matchedModel.variants.length > 0 || currentVariant !== undefined) {
      variantOptions.push({ value: DEFAULT_VARIANT_VALUE, label: I18n.T("variant.default") });
      if (currentVariant !== undefined && !hasKnownVariant) {
        variantOptions.push({
          value: currentVariant,
          label: I18n.T("variant.unavailableOption", { variant: currentVariant }),
        });
      }
      for (const variant of matchedModel.variants) {
        variantOptions.push({ value: variant, label: variant });
      }
    }
  }

  const isUnavailableVariant =
    matchedModel !== undefined && parsed.variant !== undefined && !matchedModel.variants.includes(parsed.variant);

  const items: UiNode[] = [];

  if (isUnavailableModel || isUnavailableVariant) {
    const unavailableHint = isUnavailableModel
      ? I18n.T("model.unavailableOption", {
          model: parsed.variant ? `${parsed.base}#${parsed.variant}` : parsed.base,
        })
      : I18n.T("variant.unavailableOption", { variant: parsed.variant ?? "" });
    items.push(
      ui.icon("warning", MODEL_WARN_ICON_STYLE, {
        key: `${keyPrefix}-warn`,
        help: unavailableHint,
      }),
    );
  }

  items.push(
    ui.select({
      key: `${keyPrefix}-model`,
      label: I18n.T("model.label", { role: roleLabel }),
      options: modelOptions,
      value: parsed.base,
      placeholder: I18n.T("model.placeholder"),
      disabled,
      minW: 180,
      maxW: 280,
      shrink: true,
      onChange: view.Handler((ev) => {
        if (typeof ev.value !== "string") return;
        if (ev.value === INHERIT_PARENT) {
          onChange(INHERIT_PARENT);
          return;
        }
        const nextModel = catalog.byBase.get(ev.value);
        const currentVariant = parsed.variant;
        const preservedVariant =
          nextModel !== undefined && currentVariant !== undefined && nextModel.variants.includes(currentVariant)
            ? currentVariant
            : undefined;
        onChange(joinModelSpec(ev.value, preservedVariant));
      }),
    }),
  );

  if (variantOptions.length > 0) {
    items.push(
      ui.select({
        key: `${keyPrefix}-variant`,
        label: I18n.T("variant.label", { role: roleLabel }),
        options: variantOptions,
        value: parsed.variant ?? DEFAULT_VARIANT_VALUE,
        disabled,
        minW: 96,
        shrink: true,
        onChange: view.Handler((ev) => {
          if (typeof ev.value !== "string") return;
          onChange(joinModelSpec(parsed.base, ev.value === DEFAULT_VARIANT_VALUE ? undefined : ev.value));
        }),
      }),
    );
  }

  return ui.row(
    alignEnd ? MODEL_CONTROLS_END_STYLE : MODEL_CONTROLS_START_STYLE,
    { key: `${keyPrefix}-controls` },
    items,
  );
}

export function registerPstackSettings(ctx: WindowContext, servers: ServerSelection, state: PstackState): void {
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  let catalog: ModelCatalog | undefined;
  let disposed = false;
  let pageContribution: Contribution | undefined;

  function renderOverviewSection(
    view: View,
    current: SettingsView,
    form: Readonly<ServerForm>,
    rolesDirty: boolean,
    busy: boolean,
  ): UiNode {
    const budgetOptions: UiSelectOption[] = BUDGETS.map((budget) => ({
      value: budget,
      label: I18n.T(`budget.${budget}`),
    }));

    const overviewRow = ui.row(OVERVIEW_ROW_STYLE, { key: "pstack-overview-row" }, [
      ui.col(OVERVIEW_LEFT_STYLE, [
        ui.row({ gap: 12, align: "center" }, [
          ui.text(I18n.T("overview.version"), ROW_TITLE),
          ui.badge({ key: "pstack-version-badge", text: `v${current.upstreamVersion}` }),
        ]),
        ui.text(
          I18n.T("overview.bundle", {
            skills: I18n.T("overview.bundle.skills", { count: current.skillCount }),
            commands: I18n.T("overview.bundle.commands", { count: current.workflowCommandCount }),
          }),
          MUTED,
        ),
      ]),
      ui.text(I18n.T("overview.modelsCount", { count: current.availableModels.length }), META_TEXT),
    ]);

    const budgetRow = ui.settingsRow(
      {
        id: "pstack-budget",
        title: I18n.T("budget.label"),
        description: I18n.T("budget.description"),
      },
      ui.row(CONTROLS_ROW_STYLE, { key: "pstack-budget-controls" }, [
        ui.select({
          key: "pstack-budget-select",
          label: I18n.T("budget.label"),
          options: budgetOptions,
          value: form.draft?.budget ?? current.budget,
          disabled: busy,
          minW: 150,
          onChange: view.Handler((ev) => {
            if (typeof ev.value !== "string" || !isBudget(ev.value)) return;
            state.setBudgetDraft(ev.value);
          }),
        }),
        ui.button({
          key: "pstack-budget-apply",
          text: I18n.T("budget.apply"),
          variant: "neutral",
          size: "small",
          disabled: busy || rolesDirty,
          loading: form.pending === "budget",
          help: rolesDirty ? I18n.T("budget.applyDisabledHint") : undefined,
          helpSide: "top",
          onPress: view.Handler(() => {
            void state.applyBudget();
          }),
        }),
      ]),
    );

    const sectionItems: UiNode[] = [
      ui.settingsList({ key: "pstack-overview-list", title: I18n.T("overview") }, [overviewRow, budgetRow]),
    ];

    if (current.unavailableModels.length > 0) {
      sectionItems.push(
        ui.frame(WARN_BANNER_STYLE, { key: "pstack-unavailable-banner" }, [
          ui.icon("warning", WARN_ICON_STYLE),
          ui.col(WARN_TEXT_COL_STYLE, [
            ui.text(I18n.T("overview.unavailableTitle"), WARN_TITLE),
            ui.text(
              I18n.T("overview.unavailableDescription", {
                models: I18n.List([...current.unavailableModels]),
              }),
              WARN_DESC,
            ),
          ]),
        ]),
      );
    }

    return ui.col(SECTION_COL_STYLE, { key: "pstack-overview-section" }, sectionItems);
  }

  function renderSingleRolesSection(
    view: View,
    activeRoles: RoleConfig,
    catalog: ModelCatalog,
    settingsVersion: string,
    busy: boolean,
  ): UiNode {
    const rows = SINGLE_ROLE_KEYS.map((role) => {
      const id = roleEntryId(role);
      return view.Memo(id, `${settingsVersion}|${activeRoles[role]}`, () => {
        const roleLabel = I18n.T(`role.${role}.title`);
        return ui.settingsRow(
          {
            id,
            title: roleLabel,
            description: I18n.T(`role.${role}.description`),
          },
          renderModelSpecControls(
            I18n,
            view,
            id,
            roleLabel,
            activeRoles[role],
            catalog,
            busy,
            (spec) => state.updateSingleRole(role, spec),
            true,
          ),
        );
      });
    });

    return ui.settingsList({ key: "pstack-single-roles", title: I18n.T("singleRoles.section") }, rows);
  }

  function renderPanelRolesSection(
    view: View,
    activeRoles: RoleConfig,
    catalog: ModelCatalog,
    settingsVersion: string,
    busy: boolean,
  ): UiNode {
    const blocks: UiNode[] = LIST_ROLE_KEYS.map((role) => {
      const id = roleEntryId(role);
      const entries = activeRoles[role];
      const isPriorityOrdered = role === "arena cross-judge pool";
      const roleTitle = I18n.T(`role.${role}.title`);

      const entryNodes = ui.each(
        entries,
        (_, index) => `${id}-entry-${index}`,
        (spec, index) => `${settingsVersion}|${isPriorityOrdered && index === entries.length - 1}|${spec}`,
        (entrySpec, index) => {
          const entryPrefix = `${id}-entry-${index}`;
          const leftItems: UiNode[] = [];
          if (isPriorityOrdered) {
            leftItems.push(
              ui.badge({
                key: `${entryPrefix}-priority`,
                text: `#${index + 1}`,
                help: I18n.T("panel.priority", { index: index + 1 }),
                helpSide: "top",
              }),
            );
          }
          leftItems.push(
            renderModelSpecControls(
              I18n,
              view,
              entryPrefix,
              I18n.T("panel.entryLabel", { role: roleTitle, index: index + 1 }),
              entrySpec,
              catalog,
              busy,
              (spec) => state.updatePanelEntry(role, index, spec),
              false,
            ),
          );

          const actionButtons: UiNode[] = [];
          if (isPriorityOrdered) {
            actionButtons.push(
              ui.iconButton({
                key: `${entryPrefix}-up`,
                icon: "chevron-up",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("panel.moveUp"),
                help: I18n.T("panel.moveUp"),
                helpSide: "top",
                disabled: index === 0 || busy,
                onPress: view.Handler(() => {
                  state.movePanelEntry(role, index, -1);
                }),
              }),
              ui.iconButton({
                key: `${entryPrefix}-down`,
                icon: "chevron-down",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("panel.moveDown"),
                help: I18n.T("panel.moveDown"),
                helpSide: "top",
                disabled: index === entries.length - 1 || busy,
                onPress: view.Handler(() => {
                  state.movePanelEntry(role, index, 1);
                }),
              }),
            );
          }
          actionButtons.push(
            ui.iconButton({
              key: `${entryPrefix}-remove`,
              icon: "trash",
              size: "small",
              variant: "ghost-muted",
              label: I18n.T("panel.remove"),
              help: I18n.T("panel.remove"),
              helpSide: "top",
              disabled: busy,
              onPress: view.Handler(() => {
                state.removePanelEntry(role, index);
              }),
            }),
          );

          return ui.frame(PANEL_ITEM_FRAME_STYLE, { key: entryPrefix }, [
            ui.row(PANEL_ITEM_LEFT_STYLE, { key: `${entryPrefix}-left` }, leftItems),
            ui.row(PANEL_ITEM_ACTIONS_STYLE, { key: `${entryPrefix}-actions` }, actionButtons),
          ]);
        },
      );

      return ui.col(PANEL_BLOCK_STYLE, { key: `${id}-block` }, [
        ui.settingsRow(
          {
            id,
            title: roleTitle,
            description: I18n.T(`role.${role}.description`),
          },
          ui.button({
            key: `${id}-add`,
            text: I18n.T("panel.add"),
            icon: "plus",
            variant: "neutral",
            size: "small",
            disabled: busy,
            onPress: view.Handler(() => {
              state.addPanelEntry(role, [...catalog.byBase.values()]);
            }),
          }),
        ),
        ui.col(
          PANEL_ENTRIES_STYLE,
          { key: `${id}-entries` },
          entryNodes.length ? entryNodes : [ui.text(I18n.T("panel.empty"), EMPTY_TEXT, { key: `${id}-empty` })],
        ),
      ]);
    });

    return ui.settingsList({ key: "pstack-panel-roles", title: I18n.T("panelRoles.section") }, blocks);
  }

  function retryButton(view: View, disabled: boolean): UiNode {
    return ui.button({
      key: "pstack-retry-btn",
      text: I18n.T("retry"),
      variant: "neutral",
      size: "small",
      disabled,
      onPress: view.Handler(state.retry),
    });
  }

  function renderActionsSection(view: View, form: Readonly<ServerForm>, busy: boolean): UiNode {
    const { pending, actionError } = form;
    const dirty = form.draft !== undefined;
    const actionButtons: UiNode[] = [
      ui.button({
        key: "pstack-reset-btn",
        text: I18n.T("actions.reset"),
        icon: "reset",
        variant: "ghost-muted",
        size: "small",
        disabled: busy,
        loading: pending === "reset",
        onPress: view.Handler(() => {
          void state.resetToDefaults();
        }),
      }),
    ];

    if (dirty) {
      actionButtons.push(
        ui.button({
          key: "pstack-discard-btn",
          text: I18n.T("actions.discard"),
          variant: "ghost-muted",
          size: "small",
          disabled: busy,
          onPress: view.Handler(() => {
            state.discardDraft();
          }),
        }),
      );
    }

    actionButtons.push(
      ui.button({
        key: "pstack-save-btn",
        text: I18n.T("actions.save"),
        variant: "contrast",
        size: "small",
        disabled: !dirty || busy,
        loading: pending === "save",
        onPress: view.Handler(() => {
          void state.saveChanges();
        }),
      }),
    );

    const sectionItems: UiNode[] = [
      ui.settingsList({ key: "pstack-actions-list" }, [
        ui.settingsRow(
          {
            id: "pstack-actions",
            title: dirty ? I18n.T("actions.unsaved") : I18n.T("actions.upToDate"),
          },
          ui.row(CONTROLS_ROW_STYLE, { key: "pstack-actions-row" }, actionButtons),
        ),
      ]),
    ];

    if (form.loadError) {
      sectionItems.push(
        ui.row(LOAD_ERROR_ROW_STYLE, { key: "pstack-load-error" }, [
          ui.text(I18n.T(form.loadError), ERROR_TEXT, { grow: 1, shrink: true, minW: 0 }),
          retryButton(view, form.request !== undefined),
        ]),
      );
    } else if (actionError !== undefined) {
      const message =
        actionError.key === "invalid" ? I18n.T("invalid", { message: actionError.message }) : I18n.T(actionError.key);
      sectionItems.push(ui.text(message, ERROR_TEXT, { key: "pstack-action-error" }));
    }

    return ui.col(SECTION_COL_STYLE, { key: "pstack-actions-section" }, sectionItems);
  }

  function renderPage(view: View, localeId: string, look: string): UiNode {
    const form = state.currentForm();
    if (!form?.settings) {
      const msg = state.statusMessage();
      let statusItems: UiNode[];
      if (msg === undefined) {
        statusItems = [ui.loader({ key: "pstack-loader", size: 14 }), ui.text(I18n.T("loading"), MUTED)];
      } else if (form?.loadError) {
        statusItems = [
          ui.text(msg, MUTED, { grow: 1, shrink: true, minW: 0, role: "alert" }),
          retryButton(view, form.request !== undefined),
        ];
      } else {
        statusItems = [ui.text(msg, MUTED)];
      }

      return ui.col(PAGE_COL_STYLE, { key: "pstack-page-loading" }, [
        ui.settingsList({ key: "pstack-loading-list", title: I18n.T("overview") }, [
          ui.row(STATUS_ROW_STYLE, { key: "pstack-status-row" }, statusItems),
        ]),
      ]);
    }

    const current = form.settings;
    if (catalog?.source !== current.availableModels || catalog.localeId !== localeId) {
      catalog = buildCatalog(I18n, current.availableModels, localeId);
    }
    const activeRoles = form.draft?.roles ?? current.roles;
    const rolesDirty = hasRoleEdits(form.draft);
    const busy = form.pending !== undefined || form.loadError !== undefined;
    const settingsVersion = `${form.settingsVersion}|${look}|${busy}`;

    return ui.col(PAGE_COL_STYLE, { key: "pstack-page" }, [
      view.Memo(
        "overview",
        `${settingsVersion}|${form.draft?.budget ?? current.budget}|${rolesDirty}|${form.pending}`,
        () => renderOverviewSection(view, current, form, rolesDirty, busy),
      ),
      renderSingleRolesSection(view, activeRoles, catalog, settingsVersion, busy),
      renderPanelRolesSection(view, activeRoles, catalog, settingsVersion, busy),
      view.Memo(
        "form-actions",
        JSON.stringify([
          settingsVersion,
          !!form.draft,
          form.pending,
          form.actionError,
          form.loadError,
          form.loadError !== undefined && form.request !== undefined,
        ]),
        () => renderActionsSection(view, form, busy),
      ),
    ]);
  }

  function registerPage(): void {
    pageContribution?.Withdraw();
    pageContribution = ctx.AddSettingsPage({
      id: "pstack",
      icon: "sliders",
      title: I18n.T("title"),
      description: I18n.T("description"),
      entries: [
        {
          id: "pstack-budget",
          title: I18n.T("budget.label"),
          description: I18n.T("budget.description"),
          keywords: "pstack reasoning budget xhigh high medium small large",
        },
        ...ALL_ROLE_KEYS.map((role) => ({
          id: roleEntryId(role),
          title: I18n.T(`role.${role}.title`),
          description: I18n.T(`role.${role}.description`),
          keywords: roleSearchKeywords(role),
        })),
      ],
      renderActions: (view) =>
        view.Memo("actions", `${servers.version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`, () =>
          renderServerSwitcher(ctx, view, {
            selection: servers,
            key: "pstack-server-switcher",
          }),
        ),
      render: (view) => {
        state.ensureLoaded();
        const localeId = I18n.Locale().id;
        const look = `${localeId}|${Theme.Current().id}|${view.dark}`;
        return view.Memo("page", `${state.version()}|${servers.version()}|${look}`, () =>
          renderPage(view, localeId, look),
        );
      },
    });
  }

  registerPage();

  const i18nConn = I18n.Changed.Connect(() => {
    if (disposed) return;
    registerPage();
    state.notifyUi();
  });

  ctx.Disposing.Connect(() => {
    disposed = true;
    i18nConn.Disconnect();
    pageContribution = undefined;
  });
}
