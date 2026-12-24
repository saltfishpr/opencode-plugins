import {
  createServerSettingsStore,
  type ServerSelection,
  type ServerSettingsLoadResult,
} from "@saltfishpr/opencode-shared-gui";

import type { MutationResult } from "../src/rpc";
import { callPstackRpc, type RpcFailure, type RpcResult } from "./rpc-client";
import {
  applyModelToRoleSpec,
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
const RETRY_DELAYS_SEC = [0.5, 1, 2] as const;
const HOT_STATE_VERSION = 2;

type FormValues = Pick<SettingsView, "budget" | "roles">;
type LoadError = "unavailable" | "updatePlugin" | "loadFailed";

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
  readonly serverKey: string;
  readonly settings?: SettingsView;
  readonly settingsVersion: number;
  readonly draft?: Draft;
  readonly loadError?: LoadError;
  readonly reloadError?: LoadError;
  readonly reloading: boolean;
  readonly mutating: boolean;
  readonly pendingAction?: Action;
  readonly actionError?: ActionError;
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
  applyModelToSingleRoles(targetBase: string, targetVariants: readonly string[] | undefined): void;
  hasBulkUndo(): boolean;
  undoBulkApply(): void;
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

function isAction(tag: string | undefined): tag is Action {
  return tag === "save" || tag === "budget" || tag === "reset";
}

export function createPstackState(ctx: WindowContext, selection: ServerSelection): PstackState {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const drafts = new Map<string, Draft>();
  const actionErrors = new Map<string, ActionError>();
  const bulkUndo = new Map<string, { readonly draft: Draft | undefined }>();

  const store = createServerSettingsStore<SettingsView, LoadError>(ctx, {
    selection,
    async load({ serverKey, isCancelled }): Promise<ServerSettingsLoadResult<SettingsView, LoadError>> {
      for (let attempt = 0; !isCancelled(); attempt += 1) {
        const res = await callPstackRpc(Server, serverKey, "getSettings", {}, RPC_TIMEOUT_SEC);
        if (isCancelled()) return { ok: false, error: "loadFailed" };
        if (res.ok) {
          return { ok: true, settings: res.output };
        }
        const delay = RETRY_DELAYS_SEC[attempt];
        if (res.error.type === "rpc.unavailable" && delay !== undefined) {
          await task.wait(delay);
          continue;
        }
        return { ok: false, error: rpcErrorKey(res.error) ?? "loadFailed" };
      }
      return { ok: false, error: "loadFailed" };
    },
    onSettings(serverKey, settings) {
      const draft = drafts.get(serverKey);
      if (draft !== undefined && valuesEqual(draft, settings)) {
        drafts.delete(serverKey);
        bulkUndo.delete(serverKey);
      }
    },
  });

  const selectionConn = selection.changed.Connect(() => {
    if (task.signal.aborted) return;
    const listed = new Set(selection.keys());
    for (const key of drafts.keys()) {
      if (!listed.has(key)) drafts.delete(key);
    }
    for (const key of actionErrors.keys()) {
      if (!listed.has(key)) actionErrors.delete(key);
    }
    for (const key of bulkUndo.keys()) {
      if (!listed.has(key)) bulkUndo.delete(key);
    }
  });

  ctx.Disposing.Connect(() => {
    selectionConn.Disconnect();
  });

  function currentForm(): Readonly<ServerForm> | undefined {
    const snap = store.snapshot();
    if (snap.status === "unavailable") return undefined;
    const draft = drafts.get(snap.serverKey);
    const actionError = actionErrors.get(snap.serverKey);
    if (snap.status === "ready") {
      return {
        serverKey: snap.serverKey,
        settings: snap.settings,
        settingsVersion: snap.settingsVersion,
        draft,
        reloadError: snap.reloadError,
        reloading: snap.reloading,
        mutating: snap.mutating,
        pendingAction: isAction(snap.mutationTag) ? snap.mutationTag : undefined,
        actionError,
      };
    }
    if (snap.status === "error") {
      return {
        serverKey: snap.serverKey,
        settingsVersion: 0,
        draft,
        loadError: snap.error,
        reloading: false,
        mutating: false,
        actionError,
      };
    }
    return {
      serverKey: snap.serverKey,
      settingsVersion: 0,
      draft,
      reloading: true,
      mutating: false,
      actionError,
    };
  }

  function readyEditableSnapshot() {
    const snap = store.snapshot();
    if (snap.status !== "ready" || snap.mutating || snap.reloading || snap.reloadError !== undefined) {
      return undefined;
    }
    return snap;
  }

  function retry(): void {
    void store.reload();
  }

  ctx.BindHotState(
    (): HotStateSnapshot => {
      const savedDrafts: HotStateSnapshot["drafts"] = [];
      for (const [serverKey, draft] of drafts) {
        const snap = store.snapshot(serverKey);
        if (snap.status === "ready" && snap.reloadError !== undefined) continue;
        savedDrafts.push({ serverKey, ...draft });
      }
      const serverKey = selection.selectedKey();
      return { version: HOT_STATE_VERSION, ...(serverKey !== undefined ? { serverKey } : {}), drafts: savedDrafts };
    },
    (raw: unknown) => {
      if (!isHotState(raw)) return;
      for (const { serverKey, ...draft } of raw.drafts) {
        if (!valuesEqual(draft, draft.base)) drafts.set(serverKey, draft);
      }
      if (raw.serverKey !== undefined && raw.serverKey !== selection.selectedKey()) selection.select(raw.serverKey);
      store.notify();
    },
  );

  function statusMessage(): string | undefined {
    const snap = store.snapshot();
    if (snap.status === "unavailable") {
      if (snap.reason === "no-servers") return undefined;
      if (snap.reason === "incompatible") return I18n.T("incompatible");
      return I18n.T("offline");
    }
    if (snap.status === "error") return I18n.T(snap.error);
    return undefined;
  }

  function editDraft(
    edit: (values: FormValues) => FormValues | undefined,
    options?: { readonly keepUndo?: boolean },
  ): void {
    const snap = readyEditableSnapshot();
    if (!snap) return;
    const settings = snap.settings;
    const draft = drafts.get(snap.serverKey);
    const next = edit(draft ?? settings);
    if (!next) return;
    if (!options?.keepUndo) bulkUndo.delete(snap.serverKey);
    const base = draft?.base ?? { budget: settings.budget, roles: settings.roles };
    if (valuesEqual(next, base) || valuesEqual(next, settings)) {
      drafts.delete(snap.serverKey);
    } else {
      drafts.set(snap.serverKey, { ...next, base, baseRevision: draft?.baseRevision ?? settings.revision });
    }
    actionErrors.delete(snap.serverKey);
    store.notify();
  }

  function editPanel(key: ListRoleKey, edit: (entries: readonly string[]) => string[] | undefined): void {
    editDraft(({ budget, roles }) => {
      const entries = edit(roles[key]);
      if (entries) return { budget, roles: { ...roles, [key]: entries } };
    });
  }

  function discardDraft(): void {
    const snap = readyEditableSnapshot();
    if (!snap || !drafts.has(snap.serverKey)) return;
    drafts.delete(snap.serverKey);
    bulkUndo.delete(snap.serverKey);
    actionErrors.delete(snap.serverKey);
    store.notify();
  }

  async function runMutation(
    serverKey: string,
    action: Action,
    request: () => Promise<RpcResult<MutationResult>>,
    successToast: () => string,
  ): Promise<void> {
    await store.mutate(
      serverKey,
      async (m) => {
        actionErrors.delete(serverKey);
        const res = await request();
        if (task.signal.aborted || !selection.keys().includes(serverKey)) return;
        if (!res.ok) {
          actionErrors.set(serverKey, { key: rpcErrorKey(res.error) ?? "saveFailed" });
          return;
        }
        switch (res.output.status) {
          case "invalid":
            actionErrors.set(serverKey, { key: "invalid", message: res.output.message });
            return;
          case "saveFailed":
            actionErrors.set(serverKey, { key: "saveFailed" });
            return;
          case "conflict":
            actionErrors.set(serverKey, { key: "changed" });
            drafts.delete(serverKey);
            bulkUndo.delete(serverKey);
            break;
          case "ok":
            drafts.delete(serverKey);
            bulkUndo.delete(serverKey);
            if (selection.selectedKey() === serverKey && selection.isReady(serverKey)) {
              Toast.Success(successToast());
            }
            break;
        }
        await m.reload();
      },
      { tag: action },
    );
  }

  async function saveChanges(): Promise<void> {
    const snap = readyEditableSnapshot();
    if (!snap) return;
    const draft = drafts.get(snap.serverKey);
    if (!draft) return;
    const { baseRevision: revision, budget, roles } = draft;
    await runMutation(
      snap.serverKey,
      "save",
      () => callPstackRpc(Server, snap.serverKey, "updateSettings", { revision, budget, roles }, RPC_TIMEOUT_SEC),
      () => I18n.T("actions.saved"),
    );
  }

  async function applyBudget(): Promise<void> {
    const snap = readyEditableSnapshot();
    if (!snap) return;
    const draft = drafts.get(snap.serverKey);
    if (hasRoleEdits(draft)) return;
    const budget = draft?.budget ?? snap.settings.budget;
    const revision = draft?.baseRevision ?? snap.settings.revision;
    await runMutation(
      snap.serverKey,
      "budget",
      () => callPstackRpc(Server, snap.serverKey, "applyBudget", { revision, budget }, RPC_TIMEOUT_SEC),
      () => I18n.T("budget.applied", { budget: I18n.T(`budget.${budget}`) }),
    );
  }

  async function resetToDefaults(): Promise<void> {
    const snap = readyEditableSnapshot();
    if (!snap) return;
    const revision = drafts.get(snap.serverKey)?.baseRevision ?? snap.settings.revision;
    const confirmed = await Dialog.ConfirmAsync({
      title: I18n.T("reset.title"),
      body: I18n.T("reset.description"),
      confirmLabel: I18n.T("reset.confirm"),
      cancelLabel: I18n.T("reset.cancel"),
      destructive: true,
    });
    if (!confirmed || task.signal.aborted) return;
    const latest = readyEditableSnapshot();
    if (!latest || latest.serverKey !== snap.serverKey) return;
    await runMutation(
      snap.serverKey,
      "reset",
      () => callPstackRpc(Server, snap.serverKey, "resetSettings", { revision }, RPC_TIMEOUT_SEC),
      () => I18n.T("reset.done"),
    );
  }

  return {
    currentForm,
    statusMessage,
    retry,
    version: () => store.version(),
    notifyUi: () => store.notify(),
    ensureLoaded: () => store.ensureLoaded(),
    setBudgetDraft: (budget) => editDraft(({ roles }) => ({ budget, roles })),
    updateSingleRole: (key, spec) => editDraft(({ budget, roles }) => ({ budget, roles: { ...roles, [key]: spec } })),
    applyModelToSingleRoles: (targetBase, targetVariants) => {
      const snap = readyEditableSnapshot();
      if (!snap) return;
      const before = drafts.get(snap.serverKey);
      const beforeValues: FormValues = before ?? { budget: snap.settings.budget, roles: snap.settings.roles };
      let changed = false;
      editDraft(
        ({ budget, roles }) => {
          const nextRoles = { ...roles };
          for (const key of SINGLE_ROLE_KEYS) {
            const nextSpec = applyModelToRoleSpec(roles[key], targetBase, targetVariants);
            if (nextSpec === roles[key]) continue;
            nextRoles[key] = nextSpec;
            changed = true;
          }
          return changed ? { budget, roles: nextRoles } : undefined;
        },
        { keepUndo: true },
      );
      if (!changed) return;
      const after = drafts.get(snap.serverKey);
      const afterValues: FormValues = after ?? { budget: snap.settings.budget, roles: snap.settings.roles };
      if (valuesEqual(beforeValues, afterValues)) return;
      bulkUndo.set(snap.serverKey, { draft: before });
    },
    hasBulkUndo: () => {
      const snap = store.snapshot();
      return snap.status === "ready" && bulkUndo.has(snap.serverKey);
    },
    undoBulkApply: () => {
      const snap = readyEditableSnapshot();
      if (!snap) return;
      const entry = bulkUndo.get(snap.serverKey);
      if (entry === undefined) return;
      bulkUndo.delete(snap.serverKey);
      if (entry.draft === undefined) {
        drafts.delete(snap.serverKey);
      } else {
        drafts.set(snap.serverKey, entry.draft);
      }
      actionErrors.delete(snap.serverKey);
      store.notify();
    },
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
