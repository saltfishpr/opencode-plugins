import ui from "@opencode/ui";
import { renderServerSwitcher, type ServerSelection } from "@saltfishpr/opencode-shared-gui";

import { createModelPicker, type ModelPickerOption } from "./model-picker";
import {
  INHERIT_PARENT,
  joinModelSpec,
  LIST_ROLE_KEYS,
  modelBase,
  SINGLE_ROLE_KEYS,
  splitModelSpec,
  type AvailableModel,
  type RoleConfig,
  type SettingsView,
} from "./shared";
import type { PstackState, ServerForm } from "./state";

const ALL_ROLE_KEYS = [...SINGLE_ROLE_KEYS, ...LIST_ROLE_KEYS] as const;
type RoleKey = (typeof ALL_ROLE_KEYS)[number];

interface ModelCatalog {
  readonly source: readonly AvailableModel[];
  readonly byBase: Map<string, AvailableModel>;
  readonly models: AvailableModel[];
}

function buildCatalog(source: readonly AvailableModel[]): ModelCatalog {
  const models = [...source].sort((a, b) => {
    const providerCmp = a.providerID.localeCompare(b.providerID);
    if (providerCmp !== 0) return providerCmp;
    return (a.name || a.modelID).localeCompare(b.name || b.modelID);
  });
  const byBase = new Map<string, AvailableModel>();
  for (const model of models) {
    byBase.set(modelBase(model), model);
  }
  return { source, byBase, models };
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

const CONTROLS_ROW_STYLE = Object.freeze({
  gap: 12,
  align: "center",
  justify: "end",
  wrap: true,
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

const MODEL_TRIGGER_STYLE = Object.freeze({
  direction: "row",
  align: "center",
  gap: 4,
  px: 6,
  py: 4,
  radius: 6,
  hoverTransition: "instant",
  cursor: "pointer",
  minW: 180,
  maxW: 280,
  shrink: true,
} as const);

const MODEL_TRIGGER_TEXT = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 20,
  color: "text-chrome",
  truncate: true,
  shrink: true,
  minW: 0,
} as const);

const MODEL_TRIGGER_CHEVRON = Object.freeze({
  size: 14,
  color: "icon-base",
  shrink: false,
} as const);

interface ModelPickerRequest {
  readonly title: string;
  readonly anchorKey: string;
  readonly align: "start" | "end";
  readonly currentBase: string | undefined;
  readonly currentSpec: string | undefined;
  readonly onPick: (base: string) => void;
}

interface ModelControlContext {
  readonly openPicker: (request: ModelPickerRequest) => void;
  readonly notice: string | undefined;
  readonly onNotice: (variant: string | undefined) => void;
}

function formatModelLabel(model: Pick<AvailableModel, "providerID" | "modelID" | "name">): string {
  const display = model.name.trim() || model.modelID;
  return `${display} (${model.providerID})`;
}

function buildModelPickerOptions(
  I18n: I18nService,
  catalog: ModelCatalog,
  currentBase: string | undefined,
  currentSpec: string | undefined,
): ModelPickerOption[] {
  const inheritLabel = I18n.T("model.inheritParent");
  const options: ModelPickerOption[] = [
    {
      value: INHERIT_PARENT,
      label: inheritLabel,
      searchText: inheritLabel,
      isCurrent: currentBase === INHERIT_PARENT,
    },
  ];

  if (currentBase !== undefined && currentBase !== INHERIT_PARENT && !catalog.byBase.has(currentBase)) {
    const raw = currentSpec?.trim() || currentBase;
    const label = I18n.T("model.unavailableCurrentOption", { model: raw });
    options.push({ value: currentBase, label, searchText: `${label} ${raw}`, isCurrent: true });
  }

  for (const model of catalog.models) {
    const base = modelBase(model);
    const name = model.name.trim() || model.modelID;
    options.push({
      value: base,
      label: base,
      searchText: `${name}\n${base}\n${model.providerID}\n${model.modelID}`,
      isCurrent: base === currentBase,
    });
  }

  return options;
}

function renderModelTrigger(
  view: View,
  key: string,
  text: string,
  label: string,
  help: string | undefined,
  disabled: boolean,
  onPress: () => void,
): UiNode {
  return ui.row(
    MODEL_TRIGGER_STYLE,
    {
      key,
      role: "button",
      label,
      help,
      helpSide: "top",
      disabled,
      focusable: true,
      hover: disabled ? undefined : "surface-hover",
      onPress: view.Handler(onPress),
    },
    [
      ui.text(text, MODEL_TRIGGER_TEXT, { key: `${key}-text` }),
      ui.icon("chevron-down", MODEL_TRIGGER_CHEVRON, { key: `${key}-chevron` }),
    ],
  );
}

function renderModelSpecControls(
  I18n: I18nService,
  view: View,
  keyPrefix: string,
  roleLabel: string,
  spec: string,
  catalog: ModelCatalog,
  context: ModelControlContext,
  disabled: boolean,
  onChange: (nextSpec: string) => void,
  alignEnd: boolean,
): UiNode {
  const parsed = splitModelSpec(spec);
  const matchedModel = catalog.byBase.get(parsed.base);
  const isUnavailableModel = parsed.base !== INHERIT_PARENT && matchedModel === undefined;
  const rawSpec = parsed.variant ? `${parsed.base}#${parsed.variant}` : parsed.base;
  const triggerText =
    parsed.base === INHERIT_PARENT
      ? I18n.T("model.inheritParent")
      : matchedModel !== undefined
        ? matchedModel.name.trim() || matchedModel.modelID
        : rawSpec;
  const fullLabel =
    parsed.base === INHERIT_PARENT
      ? I18n.T("model.inheritParent")
      : matchedModel !== undefined
        ? formatModelLabel(matchedModel)
        : I18n.T("model.unavailableOption", { model: rawSpec });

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
      ? I18n.T("model.unavailableOption", { model: rawSpec })
      : I18n.T("variant.unavailableOption", { variant: parsed.variant ?? "" });
    items.push(
      ui.icon("warning", {
        key: `${keyPrefix}-warn`,
        size: 14,
        color: "status-warning",
        shrink: false,
        help: unavailableHint,
        helpSide: "top",
      }),
    );
  }

  items.push(
    renderModelTrigger(
      view,
      `${keyPrefix}-model`,
      triggerText,
      I18n.T("model.changeLabel", { role: roleLabel, model: fullLabel }),
      fullLabel,
      disabled,
      () => {
        context.openPicker({
          title: I18n.T("model.dialogTitle", { role: roleLabel }),
          anchorKey: `${keyPrefix}-model`,
          align: alignEnd ? "end" : "start",
          currentBase: parsed.base,
          currentSpec: spec,
          onPick: (value) => {
            if (value === parsed.base) return;
            if (value === INHERIT_PARENT) {
              context.onNotice(undefined);
              onChange(INHERIT_PARENT);
              return;
            }
            const nextModel = catalog.byBase.get(value);
            const currentVariant = parsed.variant;
            const preservedVariant =
              nextModel !== undefined && currentVariant !== undefined && nextModel.variants.includes(currentVariant)
                ? currentVariant
                : undefined;
            const droppedVariant = currentVariant !== undefined && preservedVariant === undefined;
            context.onNotice(droppedVariant ? currentVariant : undefined);
            onChange(joinModelSpec(value, preservedVariant));
          },
        });
      },
    ),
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
          context.onNotice(undefined);
          onChange(joinModelSpec(parsed.base, ev.value === DEFAULT_VARIANT_VALUE ? undefined : ev.value));
        }),
      }),
    );
  }

  const controlsRow = ui.row(
    alignEnd ? MODEL_CONTROLS_END_STYLE : MODEL_CONTROLS_START_STYLE,
    { key: `${keyPrefix}-controls` },
    items,
  );
  if (context.notice === undefined) return controlsRow;

  return ui.col(
    {
      key: `${keyPrefix}-spec`,
      gap: 4,
      align: alignEnd ? "end" : "start",
      shrink: true,
      minW: 0,
    },
    [
      controlsRow,
      ui.text(I18n.T("variant.resetNotice", { variant: context.notice }), {
        key: `${keyPrefix}-notice`,
        size: 12,
        weight: "regular",
        lineHeight: 16,
        color: "text-muted",
        wrap: true,
        role: "status",
        maxW: 360,
      }),
    ],
  );
}

export function registerPstackSettings(ctx: WindowContext, selection: ServerSelection, state: PstackState): void {
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  let catalog: ModelCatalog | undefined;
  let disposed = false;
  let pageContribution: Contribution | undefined;
  const variantNotices = new Map<string, Map<string, string>>();
  let batchTarget: { readonly serverKey: string; readonly base: string; readonly variant: string } | undefined;
  const picker = createModelPicker(ctx);

  function getVariantNotice(serverKey: string, keyPrefix: string): string | undefined {
    return variantNotices.get(serverKey)?.get(keyPrefix);
  }

  function setVariantNotice(serverKey: string, keyPrefix: string, variant: string | undefined): void {
    if (variant === undefined) {
      variantNotices.get(serverKey)?.delete(keyPrefix);
      return;
    }
    let perServer = variantNotices.get(serverKey);
    if (perServer === undefined) {
      perServer = new Map();
      variantNotices.set(serverKey, perServer);
    }
    perServer.set(keyPrefix, variant);
  }

  function clearVariantNotices(serverKey: string): void {
    variantNotices.delete(serverKey);
  }

  function openModelPicker(serverKey: string, request: ModelPickerRequest): void {
    if (catalog === undefined) return;
    const options = buildModelPickerOptions(I18n, catalog, request.currentBase, request.currentSpec);
    picker.open({
      title: request.title,
      anchorKey: request.anchorKey,
      align: request.align,
      options,
      onPick(value) {
        if (state.currentForm()?.serverKey === serverKey) request.onPick(value);
      },
    });
  }

  function modelControlContext(serverKey: string, keyPrefix: string): ModelControlContext {
    return {
      openPicker: (request) => openModelPicker(serverKey, request),
      notice: getVariantNotice(serverKey, keyPrefix),
      onNotice: (variant) => setVariantNotice(serverKey, keyPrefix, variant),
    };
  }

  function renderOverviewSection(current: SettingsView): UiNode {
    const overviewRow = ui.row(
      { key: "pstack-overview-row", w: "full", py: 20, gap: 16, align: "center", justify: "between" },
      [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
          ui.row({ gap: 12, align: "center" }, [
            ui.text(I18n.T("overview.version"), {
              size: 13,
              weight: "medium",
              lineHeight: 16,
              tracking: -0.04,
              color: "text-chrome",
              noWrap: true,
            }),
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
        ui.text(I18n.T("overview.modelsCount", { count: current.availableModels.length }), {
          size: 12,
          weight: "regular",
          lineHeight: 16,
          color: "text-muted",
          tabular: true,
          noWrap: true,
        }),
      ],
    );

    const sectionItems: UiNode[] = [
      ui.settingsList({ key: "pstack-overview-list", title: I18n.T("overview") }, [overviewRow]),
    ];

    if (current.unavailableModels.length > 0) {
      sectionItems.push(
        ui.frame(
          {
            key: "pstack-unavailable-banner",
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
          },
          [
            ui.icon("warning", { size: 14, color: "status-warning", mt: 1, shrink: false }),
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
              ui.text(I18n.T("overview.unavailableTitle"), {
                size: 12,
                weight: "medium",
                lineHeight: 16,
                color: "status-warning",
                wrap: true,
              }),
              ui.text(
                I18n.T("overview.unavailableDescription", {
                  models: I18n.List([...current.unavailableModels]),
                }),
                {
                  size: 12,
                  weight: "regular",
                  lineHeight: 16,
                  color: "status-warning",
                  wrap: true,
                },
              ),
            ]),
          ],
        ),
      );
    }

    return ui.col(SECTION_COL_STYLE, { key: "pstack-overview-section" }, sectionItems);
  }

  function commonSingleRoleBase(
    roles: RoleConfig,
  ): { base: string; spec: string; variant: string | undefined } | undefined {
    const firstSpec = roles[SINGLE_ROLE_KEYS[0]];
    const first = splitModelSpec(firstSpec);
    for (const role of SINGLE_ROLE_KEYS) {
      if (splitModelSpec(roles[role]).base !== first.base) return undefined;
    }
    const sameVariant = SINGLE_ROLE_KEYS.every((role) => splitModelSpec(roles[role]).variant === first.variant);
    return { base: first.base, spec: firstSpec, variant: sameVariant ? first.variant : undefined };
  }

  function renderSingleRolesSection(
    view: View,
    form: Readonly<ServerForm>,
    activeRoles: RoleConfig,
    catalog: ModelCatalog,
    settingsVersion: string,
    busy: boolean,
  ): UiNode {
    const serverKey = form.serverKey;
    if (form.draft === undefined) clearVariantNotices(serverKey);

    const storedTarget = batchTarget?.serverKey === serverKey ? batchTarget : undefined;
    const explicitBase =
      storedTarget !== undefined && (storedTarget.base === INHERIT_PARENT || catalog.byBase.has(storedTarget.base))
        ? storedTarget.base
        : undefined;
    const common = commonSingleRoleBase(activeRoles);
    const rawTarget = explicitBase ?? common?.base;
    const targetBase =
      rawTarget !== undefined && (rawTarget === INHERIT_PARENT || catalog.byBase.has(rawTarget))
        ? rawTarget
        : undefined;
    const targetModel =
      targetBase !== undefined && targetBase !== INHERIT_PARENT ? catalog.byBase.get(targetBase) : undefined;
    const targetVariants = targetModel?.variants;
    const rawTargetVariant =
      targetBase === undefined || targetBase === INHERIT_PARENT
        ? undefined
        : storedTarget !== undefined
          ? storedTarget.variant === DEFAULT_VARIANT_VALUE
            ? undefined
            : storedTarget.variant
          : common?.variant;
    const targetVariant =
      rawTargetVariant !== undefined && targetVariants?.includes(rawTargetVariant) === true
        ? rawTargetVariant
        : undefined;
    const targetSpec = targetBase === undefined ? undefined : joinModelSpec(targetBase, targetVariant);
    const batchHasChanges =
      targetSpec !== undefined && SINGLE_ROLE_KEYS.some((role) => activeRoles[role] !== targetSpec);
    const targetDisplayName =
      targetBase === undefined
        ? undefined
        : targetBase === INHERIT_PARENT
          ? I18n.T("model.inheritParent")
          : targetModel !== undefined
            ? targetModel.name.trim() || targetModel.modelID
            : targetBase;
    const targetFullLabel =
      targetBase === undefined
        ? undefined
        : targetBase === INHERIT_PARENT
          ? I18n.T("model.inheritParent")
          : targetModel !== undefined
            ? formatModelLabel(targetModel)
            : targetBase;

    const batchVariantOptions: UiSelectOption[] = [{ value: DEFAULT_VARIANT_VALUE, label: I18n.T("variant.default") }];
    for (const variant of targetVariants ?? []) {
      batchVariantOptions.push({ value: variant, label: variant });
    }
    const batchVariantDisabled =
      busy || targetBase === undefined || targetBase === INHERIT_PARENT || (targetVariants?.length ?? 0) === 0;

    const batchControls = ui.row(CONTROLS_ROW_STYLE, { key: "pstack-bulk-controls" }, [
      renderModelTrigger(
        view,
        "pstack-bulk-model-picker",
        targetDisplayName ?? I18n.T("model.placeholder"),
        targetFullLabel !== undefined
          ? I18n.T("batch.modelLabelCurrent", { model: targetFullLabel })
          : I18n.T("batch.modelLabel"),
        targetFullLabel,
        busy,
        () => {
          openModelPicker(serverKey, {
            title: I18n.T("batch.dialogTitle"),
            anchorKey: "pstack-bulk-model-picker",
            align: "end",
            currentBase: targetBase,
            currentSpec: targetSpec,
            onPick: (value) => {
              const nextModel = value === INHERIT_PARENT ? undefined : catalog.byBase.get(value);
              const preservedVariant =
                targetVariant !== undefined && nextModel?.variants.includes(targetVariant) === true
                  ? targetVariant
                  : undefined;
              batchTarget = {
                serverKey,
                base: value,
                variant: preservedVariant ?? DEFAULT_VARIANT_VALUE,
              };
              state.notifyUi();
            },
          });
        },
      ),
      ui.select({
        key: "pstack-bulk-variant-select",
        label: I18n.T("batch.variantLabel"),
        options: batchVariantOptions,
        value: targetVariant ?? DEFAULT_VARIANT_VALUE,
        disabled: batchVariantDisabled,
        minW: 96,
        shrink: true,
        onChange: view.Handler((ev) => {
          if (typeof ev.value !== "string" || targetBase === undefined) return;
          batchTarget = { serverKey, base: targetBase, variant: ev.value };
          state.notifyUi();
        }),
      }),
      ui.button({
        key: "pstack-bulk-model-apply",
        text: I18n.T("batch.apply"),
        variant: "neutral",
        size: "small",
        disabled: busy || targetSpec === undefined || !batchHasChanges,
        onPress: view.Handler(() => {
          if (targetSpec === undefined || !batchHasChanges) return;
          clearVariantNotices(serverKey);
          state.applySpecToSingleRoles(targetSpec);
        }),
      }),
    ]);

    const rows: (UiNode | null)[] = [
      ui.settingsRow(
        {
          id: "pstack-bulk-model",
          title: I18n.T("batch.title"),
        },
        batchControls,
      ),
      ...SINGLE_ROLE_KEYS.map((role) => {
        const id = roleEntryId(role);
        const notice = getVariantNotice(serverKey, id);
        return view.Memo(id, `${settingsVersion}|${activeRoles[role]}|${notice ?? ""}`, () => {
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
              modelControlContext(serverKey, id),
              busy,
              (spec) => state.updateSingleRole(role, spec),
              true,
            ),
          );
        });
      }),
    ];

    return ui.settingsList({ key: "pstack-single-roles", title: I18n.T("singleRoles.section") }, rows);
  }

  function renderPanelRolesSection(
    view: View,
    serverKey: string,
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
        (spec, index) =>
          `${settingsVersion}|${isPriorityOrdered && index === entries.length - 1}|${spec}|${getVariantNotice(serverKey, `${id}-entry-${index}`) ?? ""}`,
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
              modelControlContext(serverKey, entryPrefix),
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
                  clearVariantNotices(serverKey);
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
                  clearVariantNotices(serverKey);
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
                clearVariantNotices(serverKey);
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

      return ui.col({ key: `${id}-block`, w: "full", pb: 16 }, [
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
              clearVariantNotices(serverKey);
              state.addPanelEntry(role, [...catalog.byBase.values()]);
            }),
          }),
        ),
        ui.col(
          { key: `${id}-entries`, w: "full", gap: 12 },
          entryNodes.length
            ? entryNodes
            : [
                ui.text(I18n.T("panel.empty"), {
                  key: `${id}-empty`,
                  size: 12,
                  weight: "regular",
                  lineHeight: 16,
                  color: "text-faint",
                  wrap: true,
                }),
              ],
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
    const { pendingAction, actionError } = form;
    const dirty = form.draft !== undefined;
    const actionButtons: UiNode[] = [
      ui.button({
        key: "pstack-reset-btn",
        text: I18n.T("actions.reset"),
        icon: "reset",
        variant: "ghost-muted",
        size: "small",
        disabled: busy,
        loading: pendingAction === "reset",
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
        loading: pendingAction === "save",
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

    if (form.reloadError) {
      sectionItems.push(
        ui.row({ key: "pstack-load-error", w: "full", gap: 12, align: "center" }, [
          ui.text(I18n.T(form.reloadError), ERROR_TEXT, { grow: 1, shrink: true, minW: 0 }),
          retryButton(view, form.reloading || form.mutating),
        ]),
      );
    } else if (actionError !== undefined) {
      const message =
        actionError.key === "invalid" ? I18n.T("invalid", { message: actionError.message }) : I18n.T(actionError.key);
      sectionItems.push(ui.text(message, ERROR_TEXT, { key: "pstack-action-error" }));
    }

    return ui.col(SECTION_COL_STYLE, { key: "pstack-actions-section" }, sectionItems);
  }

  function renderPage(view: View, look: string): UiNode {
    const form = state.currentForm();
    if (!form?.settings) {
      const msg = state.statusMessage();
      let statusItems: UiNode[];
      if (msg === undefined) {
        statusItems = [ui.loader({ key: "pstack-loader", size: 14 }), ui.text(I18n.T("loading"), MUTED)];
      } else if (form?.loadError) {
        statusItems = [
          ui.text(msg, MUTED, { grow: 1, shrink: true, minW: 0, role: "alert" }),
          retryButton(view, form.reloading),
        ];
      } else {
        statusItems = [ui.text(msg, MUTED)];
      }

      return ui.col(PAGE_COL_STYLE, { key: "pstack-page-loading" }, [
        ui.settingsList({ key: "pstack-loading-list", title: I18n.T("overview") }, [
          ui.row(
            { key: "pstack-status-row", w: "full", py: 16, gap: 12, align: "center", role: "status" },
            statusItems,
          ),
        ]),
      ]);
    }

    const current = form.settings;
    if (catalog?.source !== current.availableModels) {
      catalog = buildCatalog(current.availableModels);
    }
    const activeRoles = form.draft?.roles ?? current.roles;
    const busy = form.mutating || form.reloading || form.reloadError !== undefined;
    const settingsVersion = `${form.settingsVersion}|${look}|${busy}`;

    return ui.col(PAGE_COL_STYLE, { key: "pstack-page" }, [
      view.Memo("overview", settingsVersion, () => renderOverviewSection(current)),
      renderSingleRolesSection(view, form, activeRoles, catalog, settingsVersion, busy),
      renderPanelRolesSection(view, form.serverKey, activeRoles, catalog, settingsVersion, busy),
      view.Memo(
        "form-actions",
        JSON.stringify([
          settingsVersion,
          !!form.draft,
          form.pendingAction,
          form.actionError,
          form.reloadError,
          form.mutating,
          form.reloading,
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
          id: "pstack-bulk-model",
          title: I18n.T("batch.title"),
          description: I18n.T("batch.description"),
          keywords: "pstack model batch unify single roles apply all",
        },
        ...ALL_ROLE_KEYS.map((role) => ({
          id: roleEntryId(role),
          title: I18n.T(`role.${role}.title`),
          description: I18n.T(`role.${role}.description`),
          keywords: roleSearchKeywords(role),
        })),
      ],
      renderActions: (view) =>
        renderServerSwitcher(ctx, view, {
          selection,
          key: "pstack-server-switcher",
        }),
      render: (view) => {
        state.ensureLoaded();
        const localeId = I18n.Locale().id;
        const look = `${localeId}|${Theme.Current().id}|${view.dark}`;
        return view.Memo("page", `${state.version()}|${look}`, () => renderPage(view, look));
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
    picker.dispose();
    i18nConn.Disconnect();
    pageContribution = undefined;
  });
}
