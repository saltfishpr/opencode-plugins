import { usePlugin, type ServerRef } from "@opencode/plugin/gui";
import { ServerSwitcher, type ServerSelection } from "@saltfishpr/opencode-shared-gui";
import { createEffect, createMemo, createResource, createSignal, For, Index, onCleanup, Show } from "solid-js";

import {
  BUDGETS,
  INHERIT_PARENT,
  LIST_ROLE_KEYS,
  rolesEqual,
  SINGLE_ROLE_KEYS,
  type ListRoleKey,
  type SingleRoleKey,
} from "../config.js";
import {
  PstackRpc,
  type AvailableModel,
  type Budget,
  type MutationResult,
  type RoleConfig,
  type SettingsView,
} from "../rpc.js";
import { definition } from "./definition.js";
import {
  cloneRoles,
  DEFAULT_VARIANT_VALUE,
  formatModelLabel,
  joinModelSpec,
  modelBase,
  pickNextModelForPanel,
  retryUnavailable,
  roleEntryId,
  splitModelSpec,
} from "./shared.js";

const REFRESH_INTERVAL_MS = 15_000;
const RPC_TIMEOUT_MS = 10_000;

type Connection = { id: string; client: ServerRef["client"] };
type LoadError = "unavailable" | "updatePlugin" | "loadFailed";
type LoadResult = { connection: Connection; settings: SettingsView } | { connection: Connection; error: LoadError };

function ModelSpecControls(props: {
  spec: string;
  availableModels: readonly AvailableModel[];
  modelIndex: ReadonlyMap<string, AvailableModel>;
  disabled: boolean;
  onChange: (nextSpec: string) => void;
}) {
  const ctx = usePlugin<typeof definition>();
  const parsed = createMemo(() => splitModelSpec(props.spec));
  const matchedModel = createMemo(() =>
    parsed().base === INHERIT_PARENT ? undefined : props.modelIndex.get(parsed().base),
  );
  const isUnavailableModel = createMemo(() => parsed().base !== INHERIT_PARENT && matchedModel() === undefined);

  const modelOptions = createMemo(() => {
    const options: Array<{ value: string; label: string }> = [
      { value: INHERIT_PARENT, label: ctx.t("model.inheritParent") },
    ];
    if (isUnavailableModel()) {
      const raw = parsed().variant ? `${parsed().base}#${parsed().variant}` : parsed().base;
      options.push({
        value: parsed().base,
        label: ctx.t("model.unavailableOption", { model: raw }),
      });
    }
    for (const model of props.availableModels) {
      options.push({
        value: modelBase(model),
        label: formatModelLabel(model),
      });
    }
    return options;
  });

  const variantOptions = createMemo(() => {
    const model = matchedModel();
    if (!model) return [];
    const currentVariant = parsed().variant;
    const hasKnownVariant = currentVariant !== undefined && model.variants.includes(currentVariant);
    if (model.variants.length === 0 && currentVariant === undefined) return [];
    const options: Array<{ value: string; label: string }> = [
      { value: DEFAULT_VARIANT_VALUE, label: ctx.t("variant.default") },
    ];
    if (currentVariant !== undefined && !hasKnownVariant) {
      options.push({
        value: currentVariant,
        label: ctx.t("variant.unavailableOption", { variant: currentVariant }),
      });
    }
    for (const variant of model.variants) {
      options.push({ value: variant, label: variant });
    }
    return options;
  });

  const isUnavailableVariant = createMemo(() => {
    const model = matchedModel();
    const currentVariant = parsed().variant;
    if (!model || currentVariant === undefined) return false;
    return !model.variants.includes(currentVariant);
  });

  function handleModelChange(nextBase: string) {
    if (nextBase === INHERIT_PARENT) {
      props.onChange(INHERIT_PARENT);
      return;
    }
    const nextModel = props.modelIndex.get(nextBase);
    const currentVariant = parsed().variant;
    const preservedVariant =
      nextModel !== undefined && currentVariant !== undefined && nextModel.variants.includes(currentVariant)
        ? currentVariant
        : undefined;
    props.onChange(joinModelSpec(nextBase, preservedVariant));
  }

  function handleVariantChange(nextVariant: string) {
    props.onChange(joinModelSpec(parsed().base, nextVariant === DEFAULT_VARIANT_VALUE ? undefined : nextVariant));
  }

  return (
    <div class="pstack-spec-controls">
      <ctx.ui.Select
        class="pstack-model-select"
        label={ctx.t("model.label")}
        options={modelOptions()}
        value={parsed().base}
        placeholder={ctx.t("model.placeholder")}
        disabled={props.disabled}
        invalid={isUnavailableModel()}
        onChange={handleModelChange}
      />
      <Show when={variantOptions().length > 0}>
        <ctx.ui.Select
          class="pstack-variant-select"
          label={ctx.t("variant.label")}
          options={variantOptions()}
          value={parsed().variant ?? DEFAULT_VARIANT_VALUE}
          disabled={props.disabled}
          invalid={isUnavailableVariant()}
          onChange={handleVariantChange}
        />
      </Show>
    </div>
  );
}

export function Settings(props: { servers: ServerSelection }) {
  const ctx = usePlugin<typeof definition>();
  const serverIDs = () => props.servers.ids();
  const selectedID = () => props.servers.selectedID();
  const selected = () => props.servers.selected();

  // Keep the same object while the server and client are unchanged, so the resource below does not refetch on render.
  const connection = createMemo<Connection | undefined>((previous) => {
    const server = selected();
    if (!server?.connected || !server.compatible) return undefined;
    const client = server.client;
    return previous?.id === server.id && previous.client === client ? previous : { id: server.id, client };
  });

  const [resource, { refetch }] = createResource(
    () => connection() ?? false,
    async (target): Promise<LoadResult> => {
      try {
        const settings = await retryUnavailable(() =>
          target.client.rpc(PstackRpc).getSettings({}, { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) }),
        );
        return { connection: target, settings };
      } catch (error) {
        const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
        let loadError: LoadError = "loadFailed";
        if (type === "rpc.unavailable") loadError = "unavailable";
        else if (type === "rpc.method_not_found") loadError = "updatePlugin";
        return { connection: target, error: loadError };
      }
    },
  );

  // `latest` suspends the host's Suspense boundary before the first result, which blanks the settings screen on mount.
  // Read it only once the resource has resolved; polling keeps `refreshing`, so loaded content stays in place.
  // Drop a result whose connection is no longer selected, so switching servers never shows the previous one's settings.
  const result = () => {
    const state = resource.state;
    if (state !== "ready" && state !== "refreshing") return undefined;
    return resource.latest?.connection === connection() ? resource.latest : undefined;
  };
  const view = () => {
    const current = result();
    return current !== undefined && "settings" in current ? current.settings : undefined;
  };

  createEffect(() => {
    if (connection() === undefined) return;
    const timer = setInterval(() => {
      if (!resource.loading) void refetch();
    }, REFRESH_INTERVAL_MS);
    onCleanup(() => clearInterval(timer));
  });

  const [pending, setPending] = createSignal<string>();
  const [actionError, setActionError] = createSignal<string>();
  const [budgetDraft, setBudgetDraft] = createSignal<Budget>("large");
  const [rolesDraft, setRolesDraft] = createSignal<RoleConfig>();
  const [hasLocalEdits, setHasLocalEdits] = createSignal(false);

  // Switching servers drops the local draft so edits never leak between servers.
  createEffect(() => {
    connection();
    setRolesDraft(undefined);
    setBudgetDraft("large");
    setHasLocalEdits(false);
    setActionError(undefined);
  });

  createEffect(() => {
    const current = view();
    if (current === undefined) return;
    if (hasLocalEdits() && rolesDraft() !== undefined) return;
    setBudgetDraft(current.budget);
    setRolesDraft(cloneRoles(current.roles));
    setHasLocalEdits(false);
  });

  const sortedAvailableModels = createMemo(() => {
    const list = view()?.availableModels ?? [];
    return [...list].sort((a, b) => {
      const providerCmp = a.providerID.localeCompare(b.providerID);
      if (providerCmp !== 0) return providerCmp;
      return (a.name || a.modelID).localeCompare(b.name || b.modelID);
    });
  });

  const modelIndex = createMemo(() => {
    const map = new Map<string, AvailableModel>();
    for (const model of sortedAvailableModels()) {
      map.set(modelBase(model), model);
    }
    return map;
  });

  const rolesDirty = createMemo(() => {
    const current = view();
    const draft = rolesDraft();
    if (current === undefined || draft === undefined) return false;
    return !rolesEqual(current.roles, draft);
  });

  const isDirty = createMemo(() => {
    const current = view();
    if (current === undefined || rolesDraft() === undefined) return false;
    return budgetDraft() !== current.budget || rolesDirty();
  });

  function statusMessage(): string | undefined {
    const server = selected();
    if (server === undefined) return serverIDs().length === 0 ? undefined : ctx.t("offline");
    if (!server.compatible) return ctx.t("incompatible");
    if (!server.connected) return ctx.t("offline");
    const current = result();
    return current !== undefined && "error" in current ? ctx.t(current.error) : undefined;
  }

  function formatMutationError(outcome: Exclude<MutationResult, { status: "ok" }>): string {
    if (outcome.status === "conflict") return ctx.t("changed");
    if (outcome.status === "invalid") return ctx.t("invalid", { message: outcome.message });
    return ctx.t("saveFailed");
  }

  function updateSingleRole(key: SingleRoleKey, spec: string) {
    const draft = rolesDraft();
    if (draft === undefined) return;
    setHasLocalEdits(true);
    setActionError(undefined);
    setRolesDraft({ ...draft, [key]: spec });
  }

  function updatePanelEntry(key: ListRoleKey, index: number, spec: string) {
    const draft = rolesDraft();
    if (draft === undefined) return;
    const next = [...draft[key]];
    next[index] = spec;
    setHasLocalEdits(true);
    setActionError(undefined);
    setRolesDraft({ ...draft, [key]: next });
  }

  function addPanelEntry(key: ListRoleKey) {
    const draft = rolesDraft();
    if (draft === undefined) return;
    const nextSpec = pickNextModelForPanel(draft[key], sortedAvailableModels());
    setHasLocalEdits(true);
    setActionError(undefined);
    setRolesDraft({ ...draft, [key]: [...draft[key], nextSpec] });
  }

  function removePanelEntry(key: ListRoleKey, index: number) {
    const draft = rolesDraft();
    if (draft === undefined) return;
    const next = draft[key].filter((_, i) => i !== index);
    setHasLocalEdits(true);
    setActionError(undefined);
    setRolesDraft({ ...draft, [key]: next });
  }

  function movePanelEntry(key: ListRoleKey, index: number, delta: -1 | 1) {
    const draft = rolesDraft();
    if (draft === undefined) return;
    const targetIndex = index + delta;
    const list = draft[key];
    if (targetIndex < 0 || targetIndex >= list.length) return;
    const currentItem = list[index];
    const targetItem = list[targetIndex];
    if (currentItem === undefined || targetItem === undefined) return;
    const next = [...list];
    next[index] = targetItem;
    next[targetIndex] = currentItem;
    setHasLocalEdits(true);
    setActionError(undefined);
    setRolesDraft({ ...draft, [key]: next });
  }

  function discardDraft() {
    const current = view();
    if (current === undefined) return;
    setBudgetDraft(current.budget);
    setRolesDraft(cloneRoles(current.roles));
    setHasLocalEdits(false);
    setActionError(undefined);
  }

  async function saveChanges() {
    const current = view();
    const draft = rolesDraft();
    const target = connection();
    if (current === undefined || draft === undefined || target === undefined || pending() !== undefined) return;
    setPending("save");
    setActionError(undefined);
    let outcome: MutationResult | undefined;
    try {
      outcome = await target.client
        .rpc(PstackRpc)
        .updateSettings(
          { revision: current.revision, budget: budgetDraft(), roles: draft },
          { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) },
        );
      if (outcome.status !== "ok") {
        setActionError(formatMutationError(outcome));
      } else {
        ctx.toast.show({ title: ctx.t("actions.saved"), variant: "success" });
      }
    } catch {
      setActionError(ctx.t("saveFailed"));
    } finally {
      try {
        if (connection() === target) await refetch();
      } finally {
        if (connection() === target && (outcome?.status === "ok" || outcome?.status === "conflict")) {
          setHasLocalEdits(false);
        }
        setPending(undefined);
      }
    }
  }

  async function applyBudget() {
    const current = view();
    const target = connection();
    if (current === undefined || target === undefined || pending() !== undefined || rolesDirty()) return;
    const chosenBudget = budgetDraft();
    setPending("budget");
    setActionError(undefined);
    let outcome: MutationResult | undefined;
    try {
      outcome = await target.client
        .rpc(PstackRpc)
        .applyBudget(
          { revision: current.revision, budget: chosenBudget },
          { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) },
        );
      if (outcome.status !== "ok") {
        setActionError(formatMutationError(outcome));
      } else {
        ctx.toast.show({
          title: ctx.t("budget.applied", { budget: ctx.t(`budget.${chosenBudget}`) }),
          variant: "success",
        });
      }
    } catch {
      setActionError(ctx.t("saveFailed"));
    } finally {
      try {
        if (connection() === target) await refetch();
      } finally {
        if (connection() === target && (outcome?.status === "ok" || outcome?.status === "conflict")) {
          setHasLocalEdits(false);
        }
        setPending(undefined);
      }
    }
  }

  async function resetToDefaults() {
    const current = view();
    const target = connection();
    if (current === undefined || target === undefined || pending() !== undefined) return;
    const confirmed = await ctx.dialogs.confirm({
      title: ctx.t("reset.title"),
      description: ctx.t("reset.description"),
      confirm: ctx.t("reset.confirm"),
      cancel: ctx.t("reset.cancel"),
      danger: true,
    });
    if (!confirmed) return;
    if (connection() !== target) return;
    const latest = view();
    if (latest === undefined) return;
    setPending("reset");
    setActionError(undefined);
    let outcome: MutationResult | undefined;
    try {
      outcome = await target.client
        .rpc(PstackRpc)
        .resetSettings({ revision: latest.revision }, { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
      if (outcome.status !== "ok") {
        setActionError(formatMutationError(outcome));
      } else {
        ctx.toast.show({ title: ctx.t("reset.done"), variant: "success" });
      }
    } catch {
      setActionError(ctx.t("saveFailed"));
    } finally {
      try {
        if (connection() === target) await refetch();
      } finally {
        if (connection() === target && (outcome?.status === "ok" || outcome?.status === "conflict")) {
          setHasLocalEdits(false);
        }
        setPending(undefined);
      }
    }
  }

  const budgetOptions = () =>
    BUDGETS.map((budget) => ({
      value: budget,
      label: ctx.t(`budget.${budget}`),
    }));

  return (
    <ctx.ui.SettingsLayout
      title={ctx.t("title")}
      description={ctx.t("description")}
      actions={
        <ServerSwitcher
          ids={serverIDs()}
          selected={selectedID()}
          onSelect={(id) => {
            props.servers.select(id);
            setActionError(undefined);
          }}
        />
      }
    >
      <Show
        when={view()}
        fallback={
          <ctx.ui.SettingsSection title={ctx.t("overview")}>
            <div class="pstack-status-message" role="status">
              <Show
                when={statusMessage()}
                fallback={
                  <>
                    <ctx.ui.Loader size="small" />
                    <span>{ctx.t("loading")}</span>
                  </>
                }
              >
                {(text: () => string) => <span>{text()}</span>}
              </Show>
            </div>
          </ctx.ui.SettingsSection>
        }
      >
        {(current: () => SettingsView) => (
          <>
            <ctx.ui.SettingsSection
              title={ctx.t("overview")}
              footer={
                <Show when={current().unavailableModels.length > 0}>
                  <div class="pstack-warning-banner" role="alert">
                    <ctx.ui.Icon name="warning" size="small" class="pstack-warning-icon" />
                    <div class="pstack-warning-copy">
                      <div class="pstack-warning-title">{ctx.t("overview.unavailableTitle")}</div>
                      <p class="pstack-warning-description">
                        {ctx.t("overview.unavailableDescription", {
                          models: current().unavailableModels.join(", "),
                        })}
                      </p>
                    </div>
                  </div>
                </Show>
              }
            >
              <ctx.ui.SettingsRow
                title={
                  <span class="pstack-overview-title">
                    <span>{ctx.t("overview.version")}</span>
                    <code class="pstack-version-tag">v{current().upstreamVersion}</code>
                  </span>
                }
                description={ctx.t("overview.bundle", {
                  skills: String(current().skillCount),
                  commands: String(current().workflowCommandCount),
                })}
              >
                <span class="pstack-overview-meta">
                  {ctx.t("overview.modelsCount", { count: String(current().availableModels.length) })}
                </span>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>

            <ctx.ui.SettingsSection title={ctx.t("budget.section")}>
              <ctx.ui.SettingsRow
                id="pstack-budget"
                title={ctx.t("budget.label")}
                description={ctx.t("budget.description")}
              >
                <div class="pstack-budget-controls">
                  <ctx.ui.Select
                    class="pstack-budget-select"
                    label={ctx.t("budget.label")}
                    options={budgetOptions()}
                    value={budgetDraft()}
                    disabled={pending() !== undefined}
                    onChange={(value) => {
                      setHasLocalEdits(true);
                      setActionError(undefined);
                      setBudgetDraft(value);
                    }}
                  />
                  <Show
                    when={rolesDirty()}
                    fallback={
                      <ctx.ui.Button
                        variant="neutral"
                        size="small"
                        disabled={pending() !== undefined}
                        busy={pending() === "budget"}
                        onClick={() => void applyBudget()}
                      >
                        {ctx.t("budget.apply")}
                      </ctx.ui.Button>
                    }
                  >
                    <ctx.ui.Tooltip value={ctx.t("budget.applyDisabledHint")} placement="top">
                      <span class="pstack-tooltip-anchor">
                        <ctx.ui.Button variant="neutral" size="small" disabled>
                          {ctx.t("budget.apply")}
                        </ctx.ui.Button>
                      </span>
                    </ctx.ui.Tooltip>
                  </Show>
                </div>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>

            <ctx.ui.SettingsSection title={ctx.t("singleRoles.section")}>
              <For each={SINGLE_ROLE_KEYS}>
                {(role) => (
                  <ctx.ui.SettingsRow
                    id={roleEntryId(role)}
                    title={ctx.t(`role.${role}.title`)}
                    description={ctx.t(`role.${role}.description`)}
                  >
                    <ModelSpecControls
                      spec={rolesDraft()?.[role] ?? current().roles[role]}
                      availableModels={sortedAvailableModels()}
                      modelIndex={modelIndex()}
                      disabled={pending() !== undefined}
                      onChange={(spec) => updateSingleRole(role, spec)}
                    />
                  </ctx.ui.SettingsRow>
                )}
              </For>
            </ctx.ui.SettingsSection>

            <ctx.ui.SettingsSection title={ctx.t("panelRoles.section")}>
              <For each={LIST_ROLE_KEYS}>
                {(role) => {
                  const entries = () => rolesDraft()?.[role] ?? current().roles[role];
                  const isPriorityOrdered = role === "arena cross-judge pool";
                  return (
                    <div class="pstack-panel-role">
                      <ctx.ui.SettingsRow
                        id={roleEntryId(role)}
                        title={ctx.t(`role.${role}.title`)}
                        description={ctx.t(`role.${role}.description`)}
                      >
                        <ctx.ui.Button
                          variant="neutral"
                          size="small"
                          icon="plus"
                          disabled={pending() !== undefined}
                          onClick={() => addPanelEntry(role)}
                        >
                          {ctx.t("panel.add")}
                        </ctx.ui.Button>
                      </ctx.ui.SettingsRow>
                      <div class="pstack-panel-entries">
                        <Show
                          when={entries().length > 0}
                          fallback={<div class="pstack-panel-empty">{ctx.t("panel.empty")}</div>}
                        >
                          <Index each={entries()}>
                            {(entry, index) => (
                              <div class="pstack-panel-entry">
                                <Show when={isPriorityOrdered}>
                                  <span
                                    class="pstack-priority-badge"
                                    title={ctx.t("panel.priority", { index: String(index + 1) })}
                                  >
                                    #{index + 1}
                                  </span>
                                </Show>
                                <ModelSpecControls
                                  spec={entry()}
                                  availableModels={sortedAvailableModels()}
                                  modelIndex={modelIndex()}
                                  disabled={pending() !== undefined}
                                  onChange={(spec) => updatePanelEntry(role, index, spec)}
                                />
                                <div class="pstack-panel-entry-actions">
                                  <Show when={isPriorityOrdered}>
                                    <ctx.ui.Tooltip value={ctx.t("panel.moveUp")} placement="top">
                                      <ctx.ui.IconButton
                                        icon="chevron-down"
                                        class="pstack-icon-flip"
                                        size="small"
                                        variant="ghost-muted"
                                        label={ctx.t("panel.moveUp")}
                                        disabled={index === 0 || pending() !== undefined}
                                        onClick={() => movePanelEntry(role, index, -1)}
                                      />
                                    </ctx.ui.Tooltip>
                                    <ctx.ui.Tooltip value={ctx.t("panel.moveDown")} placement="top">
                                      <ctx.ui.IconButton
                                        icon="chevron-down"
                                        size="small"
                                        variant="ghost-muted"
                                        label={ctx.t("panel.moveDown")}
                                        disabled={index === entries().length - 1 || pending() !== undefined}
                                        onClick={() => movePanelEntry(role, index, 1)}
                                      />
                                    </ctx.ui.Tooltip>
                                  </Show>
                                  <ctx.ui.Tooltip value={ctx.t("panel.remove")} placement="top">
                                    <ctx.ui.IconButton
                                      icon="trash"
                                      size="small"
                                      variant="ghost-muted"
                                      label={ctx.t("panel.remove")}
                                      disabled={pending() !== undefined}
                                      onClick={() => removePanelEntry(role, index)}
                                    />
                                  </ctx.ui.Tooltip>
                                </div>
                              </div>
                            )}
                          </Index>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
            </ctx.ui.SettingsSection>

            <ctx.ui.SettingsSection
              footer={
                <Show when={actionError()}>
                  {(text: () => string) => (
                    <p class="pstack-error" role="alert">
                      {text()}
                    </p>
                  )}
                </Show>
              }
            >
              <ctx.ui.SettingsRow title={isDirty() ? ctx.t("actions.unsaved") : ctx.t("actions.upToDate")}>
                <div class="pstack-actions">
                  <ctx.ui.Button
                    variant="neutral"
                    size="small"
                    icon="reset"
                    disabled={pending() !== undefined}
                    busy={pending() === "reset"}
                    onClick={() => void resetToDefaults()}
                  >
                    {ctx.t("actions.reset")}
                  </ctx.ui.Button>
                  <Show when={isDirty()}>
                    <ctx.ui.Button
                      variant="ghost-muted"
                      size="small"
                      disabled={pending() !== undefined}
                      onClick={() => discardDraft()}
                    >
                      {ctx.t("actions.discard")}
                    </ctx.ui.Button>
                  </Show>
                  <ctx.ui.Button
                    variant="contrast"
                    size="small"
                    disabled={!isDirty() || pending() !== undefined}
                    busy={pending() === "save"}
                    onClick={() => void saveChanges()}
                  >
                    {ctx.t("actions.save")}
                  </ctx.ui.Button>
                </div>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>
          </>
        )}
      </Show>
    </ctx.ui.SettingsLayout>
  );
}
