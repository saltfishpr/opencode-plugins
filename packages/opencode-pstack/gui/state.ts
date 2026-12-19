import type { ServerSelection } from "@saltfishpr/opencode-shared-gui";

import type { MutationResult } from "../src/rpc";
import { callPstackRpc, type RpcFailure, type RpcResult } from "./rpc-client";
import {
  INHERIT_PARENT,
  isBudget,
  LIST_ROLE_KEYS,
  modelBase,
  SINGLE_ROLE_KEYS,
  splitModelSpec,
  type AvailableModel,
  type Budget,
  type ListRoleKey,
  type RoleConfig,
  type SettingsView,
  type SingleRoleKey,
} from "./shared";

const RPC_TIMEOUT_SEC = 10;
const REFRESH_IDLE_MS = 15_000;
const RETRY_DELAYS_SEC = [0.5, 1, 2] as const;
const HOT_STATE_VERSION = 2;

type FormValues = Pick<SettingsView, "budget" | "roles">;

interface Draft extends FormValues {
  readonly baseRevision: number;
  readonly base: FormValues;
}

interface HotStateSnapshot {
  readonly version: typeof HOT_STATE_VERSION;
  readonly serverKey?: string;
  readonly drafts: (Draft & { serverKey: string })[];
}

type Action = "save" | "budget" | "reset";
type ActionError =
  { key: "unavailable" | "updatePlugin" | "saveFailed" | "changed" } | { key: "invalid"; message: string };

export interface ServerForm {
  readonly key: string;
  settings?: SettingsView;
  settingsVersion: number;
  draft?: Draft;
  request?: number;
  loadError?: "unavailable" | "updatePlugin" | "loadFailed";
  pending?: Action;
  actionError?: ActionError;
}

export interface PstackState {
  currentForm(): Readonly<ServerForm> | undefined;
  statusMessage(): string | undefined;
  retry(): void;
  version(): number;
  notifyUi(): void;
  ensureLoaded(): void;
  setBudgetDraft(budget: Budget): void;
  updateSingleRole(key: SingleRoleKey, spec: string): void;
  updatePanelEntry(key: ListRoleKey, index: number, spec: string): void;
  addPanelEntry(key: ListRoleKey, availableModels: readonly AvailableModel[]): void;
  removePanelEntry(key: ListRoleKey, index: number): void;
  movePanelEntry(key: ListRoleKey, index: number, delta: -1 | 1): void;
  discardDraft(): void;
  saveChanges(): Promise<void>;
  applyBudget(): Promise<void>;
  resetToDefaults(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRoleConfig(value: unknown): value is RoleConfig {
  if (!isRecord(value) || Object.keys(value).length !== SINGLE_ROLE_KEYS.length + LIST_ROLE_KEYS.length) return false;
  const isSpec = (spec: unknown) =>
    typeof spec === "string" &&
    (spec.trim() === INHERIT_PARENT || /^[^\s/]+\/(?:[^\s#]+|\S+#[^\s#]+)$/.test(spec.trim()));
  return (
    SINGLE_ROLE_KEYS.every((key) => isSpec(value[key])) &&
    LIST_ROLE_KEYS.every((key) => {
      const list = value[key];
      return Array.isArray(list) && [...list].every(isSpec);
    })
  );
}

function isHotState(value: unknown): value is HotStateSnapshot {
  if (!isRecord(value) || value.version !== HOT_STATE_VERSION || !Array.isArray(value.drafts)) return false;
  if (Object.keys(value).some((key) => key !== "version" && key !== "serverKey" && key !== "drafts")) return false;
  if (value.serverKey !== undefined && (typeof value.serverKey !== "string" || value.serverKey.trim() === ""))
    return false;
  const keys = new Set<string>();
  for (const draft of value.drafts as unknown[]) {
    if (
      !isRecord(draft) ||
      Object.keys(draft).length !== 5 ||
      typeof draft.serverKey !== "string" ||
      draft.serverKey.trim() === "" ||
      keys.has(draft.serverKey) ||
      typeof draft.baseRevision !== "number" ||
      !Number.isSafeInteger(draft.baseRevision) ||
      draft.baseRevision < 0 ||
      !isRecord(draft.base) ||
      Object.keys(draft.base).length !== 2 ||
      !isBudget(draft.base.budget) ||
      !isRoleConfig(draft.base.roles) ||
      !isBudget(draft.budget) ||
      !isRoleConfig(draft.roles)
    )
      return false;
    keys.add(draft.serverKey);
  }
  return true;
}

function rolesEqual(a: RoleConfig, b: RoleConfig): boolean {
  return (
    a === b ||
    (SINGLE_ROLE_KEYS.every((key) => a[key] === b[key]) &&
      LIST_ROLE_KEYS.every(
        (key) => a[key].length === b[key].length && a[key].every((spec, index) => spec === b[key][index]),
      ))
  );
}

function valuesEqual(a: FormValues, b: FormValues): boolean {
  return a.budget === b.budget && rolesEqual(a.roles, b.roles);
}

export function hasRoleEdits(draft: Draft | undefined): boolean {
  return draft !== undefined && !rolesEqual(draft.roles, draft.base.roles);
}

function rpcErrorKey(err: RpcFailure): "unavailable" | "updatePlugin" | undefined {
  if (err.type === "rpc.unavailable") return "unavailable";
  if (err.type === "rpc.method_not_found") return "updatePlugin";
}

export function createPstackState(ctx: WindowContext, servers: ServerSelection): PstackState {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const rev = ctx.CreateSignal<[]>();
  const forms = new Map<string, ServerForm>();
  let lastRenderedAt = 0;
  let deferredFetch: TaskHandle | undefined;
  let requestSeq = 0;

  function formFor(key: string): ServerForm {
    let form = forms.get(key);
    if (!form) {
      form = { key, settingsVersion: 0 };
      forms.set(key, form);
    }
    return form;
  }

  function currentForm(): ServerForm | undefined {
    const key = servers.selectedKey();
    return key !== undefined && servers.isReady(key) ? formFor(key) : undefined;
  }

  function notifyUi(): void {
    if (!task.signal.aborted) rev.Fire();
  }

  function cancelDeferredFetch(): void {
    deferredFetch?.cancel();
    deferredFetch = undefined;
  }

  async function fetchSettings(form: ServerForm, replaceDraft: boolean): Promise<void> {
    const seq = ++requestSeq;
    form.request = seq;
    const stale = () => task.signal.aborted || form.request !== seq;
    try {
      for (let attempt = 0; !stale(); attempt += 1) {
        const res = await callPstackRpc(Server, form.key, "getSettings", {}, RPC_TIMEOUT_SEC);
        if (stale()) return;
        if (res.ok) {
          // An idle refresh can already be in flight when the user makes the first edit.
          if (form.settings && form.draft && !replaceDraft) return;
          form.settings = res.output;
          form.settingsVersion = seq;
          form.loadError = undefined;
          if (replaceDraft || (form.draft && valuesEqual(form.draft, res.output))) form.draft = undefined;
          return;
        }
        const delay = RETRY_DELAYS_SEC[attempt];
        if (res.error.type === "rpc.unavailable" && delay !== undefined) {
          await task.wait(delay);
          continue;
        }
        if (!form.settings || replaceDraft) form.loadError = rpcErrorKey(res.error) ?? "loadFailed";
        return;
      }
    } finally {
      if (form.request === seq) {
        form.request = undefined;
        notifyUi();
      }
    }
  }

  let selected = currentForm();
  servers.changed.Connect(() => {
    const next = currentForm();
    if (next !== selected) {
      selected = next;
      lastRenderedAt = 0;
      cancelDeferredFetch();
    }
    const listed = new Set(servers.keys());
    for (const [key, form] of forms) {
      if (!listed.has(key)) {
        form.request = undefined;
        forms.delete(key);
      }
    }
    notifyUi();
  });

  function ensureLoaded(): void {
    const form = currentForm();
    if (!form || task.signal.aborted) return;
    const now = Date.now();
    const refresh = lastRenderedAt === 0 || now - lastRenderedAt >= REFRESH_IDLE_MS;
    lastRenderedAt = now;
    if (form.request !== undefined || form.pending || deferredFetch) return;
    if (!refresh && (form.settings || form.loadError)) return;
    deferredFetch = task.defer(() => {
      deferredFetch = undefined;
      if (
        !task.signal.aborted &&
        currentForm() === form &&
        form.request === undefined &&
        !form.pending &&
        (!form.settings || !form.draft || form.loadError)
      ) {
        void fetchSettings(form, form.settings !== undefined && form.loadError !== undefined);
      }
    });
  }

  function retry(): void {
    const form = currentForm();
    if (!form?.loadError || form.request !== undefined || form.pending || task.signal.aborted) return;
    cancelDeferredFetch();
    if (!form.settings) form.loadError = undefined;
    void fetchSettings(form, form.settings !== undefined);
    notifyUi();
  }

  ctx.BindHotState(
    (): HotStateSnapshot => {
      const drafts: HotStateSnapshot["drafts"] = [];
      for (const form of forms.values()) {
        if (form.draft && !(form.settings && form.loadError)) drafts.push({ serverKey: form.key, ...form.draft });
      }
      const serverKey = servers.selectedKey();
      return { version: HOT_STATE_VERSION, ...(serverKey !== undefined ? { serverKey } : {}), drafts };
    },
    (raw: unknown) => {
      if (!isHotState(raw)) return;
      for (const { serverKey, ...draft } of raw.drafts) {
        if (!valuesEqual(draft, draft.base)) formFor(serverKey).draft = draft;
      }
      if (raw.serverKey !== undefined && raw.serverKey !== servers.selectedKey()) servers.select(raw.serverKey);
      notifyUi();
    },
  );

  function statusMessage(): string | undefined {
    const server = servers.selected();
    if (server === undefined) return servers.keys().length === 0 ? undefined : I18n.T("offline");
    if (server.state === "incompatible" || servers.health(server.key)?.incompatible === true)
      return I18n.T("incompatible");
    if (!servers.isReady(server.key)) return I18n.T("offline");
    const loadError = forms.get(server.key)?.loadError;
    return loadError && I18n.T(loadError);
  }

  function editDraft(edit: (values: FormValues) => FormValues | undefined): void {
    const form = currentForm();
    if (!form?.settings || form.pending || form.loadError) return;
    const { draft, settings } = form;
    const next = edit(draft ?? settings);
    if (!next) return;
    const base = draft?.base ?? { budget: settings.budget, roles: settings.roles };
    form.draft =
      valuesEqual(next, base) || valuesEqual(next, settings)
        ? undefined
        : { ...next, base, baseRevision: draft?.baseRevision ?? settings.revision };
    form.actionError = undefined;
    notifyUi();
  }

  function editPanel(key: ListRoleKey, edit: (entries: readonly string[]) => string[] | undefined): void {
    editDraft(({ budget, roles }) => {
      const entries = edit(roles[key]);
      if (entries) return { budget, roles: { ...roles, [key]: entries } };
    });
  }

  function discardDraft(): void {
    const form = currentForm();
    if (!form?.draft || form.pending || form.loadError) return;
    form.draft = undefined;
    form.actionError = undefined;
    lastRenderedAt = 0;
    notifyUi();
  }

  async function runMutation(
    form: ServerForm,
    action: Action,
    request: () => Promise<RpcResult<MutationResult>>,
    successToast: () => string,
  ): Promise<void> {
    form.request = undefined;
    form.pending = action;
    form.actionError = undefined;
    notifyUi();
    try {
      const res = await request();
      if (task.signal.aborted || forms.get(form.key) !== form) return;
      if (!res.ok) {
        form.actionError = { key: rpcErrorKey(res.error) ?? "saveFailed" };
        return;
      }
      switch (res.output.status) {
        case "invalid":
          form.actionError = { key: "invalid", message: res.output.message };
          return;
        case "saveFailed":
          form.actionError = { key: "saveFailed" };
          return;
        case "conflict":
          form.actionError = { key: "changed" };
          break;
        case "ok":
          if (currentForm() === form) Toast.Success(successToast());
          break;
      }
      await fetchSettings(form, true);
    } finally {
      form.pending = undefined;
      notifyUi();
    }
  }

  async function saveChanges(): Promise<void> {
    const form = currentForm();
    if (!form?.settings || !form.draft || form.pending || form.loadError) return;
    const { baseRevision: revision, budget, roles } = form.draft;
    await runMutation(
      form,
      "save",
      () => callPstackRpc(Server, form.key, "updateSettings", { revision, budget, roles }, RPC_TIMEOUT_SEC),
      () => I18n.T("actions.saved"),
    );
  }

  async function applyBudget(): Promise<void> {
    const form = currentForm();
    if (!form?.settings || form.pending || form.loadError || hasRoleEdits(form.draft)) return;
    const budget = form.draft?.budget ?? form.settings.budget;
    const revision = form.draft?.baseRevision ?? form.settings.revision;
    await runMutation(
      form,
      "budget",
      () => callPstackRpc(Server, form.key, "applyBudget", { revision, budget }, RPC_TIMEOUT_SEC),
      () => I18n.T("budget.applied", { budget: I18n.T(`budget.${budget}`) }),
    );
  }

  async function resetToDefaults(): Promise<void> {
    const form = currentForm();
    if (!form?.settings || form.pending || form.loadError) return;
    const revision = form.draft?.baseRevision ?? form.settings.revision;
    const confirmed = await Dialog.ConfirmAsync({
      title: I18n.T("reset.title"),
      body: I18n.T("reset.description"),
      confirmLabel: I18n.T("reset.confirm"),
      cancelLabel: I18n.T("reset.cancel"),
      destructive: true,
    });
    if (!confirmed || task.signal.aborted || currentForm() !== form || form.pending || form.loadError) return;
    await runMutation(
      form,
      "reset",
      () => callPstackRpc(Server, form.key, "resetSettings", { revision }, RPC_TIMEOUT_SEC),
      () => I18n.T("reset.done"),
    );
  }

  ctx.Disposing.Connect(cancelDeferredFetch);

  return {
    currentForm,
    statusMessage,
    retry,
    version: () => rev.Version(),
    notifyUi,
    ensureLoaded,
    setBudgetDraft: (budget) => editDraft(({ roles }) => ({ budget, roles })),
    updateSingleRole: (key, spec) => editDraft(({ budget, roles }) => ({ budget, roles: { ...roles, [key]: spec } })),
    updatePanelEntry: (key, index, spec) =>
      editPanel(key, (entries) => {
        if (entries[index] === undefined) return;
        return entries.map((entry, i) => (i === index ? spec : entry));
      }),
    addPanelEntry: (key, models) =>
      editPanel(key, (entries) => {
        const used = new Set(entries.map((spec) => splitModelSpec(spec).base));
        const next = models.find((model) => !used.has(modelBase(model))) ?? models[0];
        return [...entries, next ? modelBase(next) : INHERIT_PARENT];
      }),
    removePanelEntry: (key, index) => editPanel(key, (entries) => entries.filter((_, i) => i !== index)),
    movePanelEntry: (key, index, delta) =>
      editPanel(key, (entries) => {
        const target = index + delta;
        const item = entries[index];
        const other = entries[target];
        if (item === undefined || other === undefined) return;
        const next = [...entries];
        next[index] = other;
        next[target] = item;
        return next;
      }),
    discardDraft,
    saveChanges,
    applyBudget,
    resetToDefaults,
  };
}
