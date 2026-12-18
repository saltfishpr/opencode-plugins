import type { AgentInput, AgentView, MutationResult } from "../types";
import { AGENT_ID } from "./presets";

const ui = require("@opencode/ui");

export const AGENT_DIALOG_ID = "acp-agent-form";

interface DialogTarget {
  readonly serverKey: string;
  readonly revision: number;
  readonly mode: "custom" | "preset" | "edit";
  readonly originalName: string;
}

interface AgentDraft {
  readonly target: DialogTarget;
  readonly name: string;
  readonly id: string;
  readonly command: string;
  readonly args: string[];
  readonly env: { key: string; savedKey: string | null; value: string | null }[];
}

export interface AgentDialogController {
  open(serverKey: string, revision: number, initial?: AgentInput | AgentView): void;
  saveHotState(): AgentDraft | null;
  loadHotState(raw: unknown): void;
}

interface ArgRow {
  readonly rowId: number;
  readonly editor: Editor;
  readonly onChange: Connection;
}

interface EnvRow {
  readonly rowId: number;
  readonly savedKey: string | null;
  readonly keyEditor: Editor;
  readonly valueEditor: Editor;
  readonly onKeyChange: Connection;
  readonly onValueChange: Connection;
  valueEdited: boolean;
}

const LABEL_STYLE = Object.freeze({ size: 12, weight: "medium" as const, color: "text-base" as const });
const HINT_STYLE = Object.freeze({ size: 11, color: "text-muted" as const, wrap: true });
const ERROR_STYLE = Object.freeze({ size: 11, color: "status-danger" as const, wrap: true, role: "alert" as const });
const FIELD_GROUP_STYLE = Object.freeze({ w: "full" as const, gap: 4 });
const ROW_STYLE = Object.freeze({ w: "full" as const, gap: 8, align: "center" as const });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAgentDraft(raw: unknown): raw is AgentDraft {
  if (!isRecord(raw) || !isRecord(raw.target)) return false;
  const target = raw.target;
  return (
    typeof target.serverKey === "string" &&
    target.serverKey !== "" &&
    typeof target.revision === "number" &&
    Number.isSafeInteger(target.revision) &&
    target.revision >= 0 &&
    (target.mode === "custom" || target.mode === "preset" || target.mode === "edit") &&
    typeof target.originalName === "string" &&
    typeof raw.name === "string" &&
    typeof raw.id === "string" &&
    typeof raw.command === "string" &&
    Array.isArray(raw.args) &&
    raw.args.every((arg) => typeof arg === "string") &&
    Array.isArray(raw.env) &&
    raw.env.every(
      (row: unknown) =>
        isRecord(row) &&
        typeof row.key === "string" &&
        (row.savedKey === null || typeof row.savedKey === "string") &&
        (row.value === null || typeof row.value === "string"),
    )
  );
}

export function registerAgentDialog(
  ctx: WindowContext,
  save: (target: DialogTarget, input: AgentInput) => Promise<MutationResult>,
): AgentDialogController {
  const I18n = ctx.GetService("I18n");
  const Dialog = ctx.GetService("Dialog");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal<[]>();

  const nameEditor = ctx.CreateEditor("");
  const idEditor = ctx.CreateEditor("");
  const commandEditor = ctx.CreateEditor("");
  // Reuse dynamic Editors across dialog opens and row edits because host Editor slots have no destroy API.
  const editorPool: Editor[] = [];

  let currentTarget: DialogTarget | null = null;
  let argRows: ArgRow[] = [];
  let envRows: EnvRow[] = [];
  let nextRowId = 1;
  let dialogGen = 0;
  let saving = false;
  let error: MutationResult | undefined;

  function notify(): void {
    if (!task.signal.aborted) changed.Fire();
  }

  function focusAfterRender(editor: Editor, isCurrent: () => boolean): void {
    task.defer(() => {
      if (!task.signal.aborted && isCurrent() && Dialog.IsOpen(AGENT_DIALOG_ID)) editor.Focus();
    });
  }

  function clearEditor(editor: Editor): void {
    editor.Blur();
    editor.SetText("");
  }

  function acquireEditor(initial: string): Editor {
    const editor = editorPool.pop() ?? ctx.CreateEditor("");
    // Always overwrite explicitly: after hot reload, host EditorStore::ensure keeps prior slot text.
    editor.SetText(initial);
    return editor;
  }

  function releaseEditor(editor: Editor): void {
    clearEditor(editor);
    editorPool.push(editor);
  }

  function releaseArgRow(row: ArgRow): void {
    row.onChange.Disconnect();
    releaseEditor(row.editor);
  }

  function releaseEnvRow(row: EnvRow): void {
    row.onKeyChange.Disconnect();
    row.onValueChange.Disconnect();
    releaseEditor(row.keyEditor);
    releaseEditor(row.valueEditor);
  }

  function clearDynamicRows(): void {
    for (const row of argRows) {
      releaseArgRow(row);
    }
    argRows = [];
    for (const row of envRows) {
      releaseEnvRow(row);
    }
    envRows = [];
  }

  function resetDialogState(): void {
    clearDynamicRows();
    clearEditor(nameEditor);
    clearEditor(idEditor);
    clearEditor(commandEditor);
    currentTarget = null;
    saving = false;
    error = undefined;
  }

  function makeArgRow(initial: string): ArgRow {
    const editor = acquireEditor(initial);
    const onChange = editor.Changed.Connect(() => {
      if (error?.field === "args") {
        error = undefined;
        notify();
      }
    });
    return { rowId: nextRowId++, editor, onChange };
  }

  function makeEnvRow(key: string, savedKey: string | null = null, value: string | null = null): EnvRow {
    const keyEditor = acquireEditor(key);
    const valueEditor = acquireEditor(value ?? "");
    const onKeyChange = keyEditor.Changed.Connect(() => {
      if (error?.field === "env") {
        error = undefined;
        notify();
      }
    });
    const onValueChange = valueEditor.Changed.Connect(() => {
      let stateChanged = false;
      if (!row.valueEdited && valueEditor.Text() !== "") {
        row.valueEdited = true;
        stateChanged = true;
      }
      if (error?.field === "env") {
        error = undefined;
        stateChanged = true;
      }
      if (stateChanged) {
        notify();
      }
    });
    const row: EnvRow = {
      rowId: nextRowId++,
      savedKey,
      keyEditor,
      valueEditor,
      onKeyChange,
      onValueChange,
      valueEdited: value !== null,
    };
    return row;
  }

  nameEditor.Changed.Connect(() => {
    if (error?.field === "name") {
      error = undefined;
      notify();
    }
  });
  idEditor.Changed.Connect(() => {
    if (error?.field === "id") {
      error = undefined;
      notify();
    }
  });
  commandEditor.Changed.Connect(() => {
    if (error?.field === "command") {
      error = undefined;
      notify();
    }
  });

  function errorFor(field: string): string | undefined {
    if (error?.field !== field) return undefined;
    return error.status === "duplicate" ? I18n.T("error.duplicate") : I18n.T(`field.${field}`);
  }

  async function submit(): Promise<void> {
    if (task.signal.aborted || saving || currentTarget === null) return;
    error = undefined;
    const target = currentTarget;
    const gen = dialogGen;

    const name = nameEditor.Text().trim();
    const id = idEditor.Text().trim();
    const command = commandEditor.Text().trim();
    const args = argRows.map((row) => row.editor.Text());

    const envEntries: Array<readonly [string, string | null]> = envRows.map((row) => {
      const key = row.keyEditor.Text().trim();
      const value = !row.valueEdited && key === row.savedKey ? null : row.valueEditor.Text();
      return [key, value] as const;
    });

    const invalidField = !name
      ? "name"
      : !AGENT_ID.test(id)
        ? "id"
        : !command
          ? "command"
          : envEntries.some(([k]) => !k) || new Set(envEntries.map(([k]) => k)).size !== envEntries.length
            ? "env"
            : undefined;

    if (invalidField !== undefined) {
      error = { status: "invalid", field: invalidField };
      notify();
      return;
    }

    saving = true;
    notify();
    try {
      const outcome = await save(target, {
        id,
        name,
        command,
        args,
        env: Object.fromEntries(envEntries),
      });
      if (task.signal.aborted || dialogGen !== gen) return;
      if (outcome.status === "ok") {
        dialogGen += 1;
        resetDialogState();
        if (Dialog.IsOpen(AGENT_DIALOG_ID)) Dialog.Close();
        notify();
      } else {
        saving = false;
        error = outcome;
        notify();
      }
    } catch {
      if (task.signal.aborted || dialogGen !== gen) return;
      saving = false;
      error = { status: "saveFailed" };
      notify();
    }
  }

  function applyDraft(draft: AgentDraft): void {
    dialogGen += 1;
    clearDynamicRows();
    currentTarget = draft.target;
    saving = false;
    error = undefined;

    nameEditor.SetText(draft.name);
    idEditor.SetText(draft.id);
    commandEditor.SetText(draft.command);
    argRows = draft.args.map(makeArgRow);
    envRows = draft.env.map((row) => makeEnvRow(row.key, row.savedKey, row.value));

    notify();
  }

  function open(serverKey: string, revision: number, initial?: AgentInput | AgentView): void {
    const editing = initial !== undefined && "envKeys" in initial;
    const name = initial?.name ?? "";
    applyDraft({
      target: { serverKey, revision, mode: editing ? "edit" : initial ? "preset" : "custom", originalName: name },
      name,
      id: initial?.id ?? "",
      command: initial?.command ?? "",
      args: initial?.args ?? [],
      env: editing ? initial.envKeys.map((key) => ({ key, savedKey: key, value: null })) : [],
    });
    const gen = dialogGen;
    Dialog.Open(AGENT_DIALOG_ID);
    focusAfterRender(nameEditor, () => dialogGen === gen);
  }

  function registerDialog(): void {
    ctx.AddDialog({
      id: AGENT_DIALOG_ID,
      title: I18n.T("agents"),
      size: "tall",
      onDismiss: () => {
        dialogGen += 1;
        resetDialogState();
        notify();
      },
      render: (view) => {
        const target = currentTarget;
        if (target === null) {
          // The host keeps an open dialog across reload even when there is no restorable draft.
          task.defer(() => {
            if (!task.signal.aborted && currentTarget === null && Dialog.IsOpen(AGENT_DIALOG_ID)) Dialog.Close();
          });
          return null;
        }

        const editorVersions = [
          nameEditor.Version(),
          idEditor.Version(),
          commandEditor.Version(),
          ...argRows.map((r) => `${r.rowId}:${r.editor.Version()}`),
          ...envRows.map(
            (r) => `${r.rowId}:${r.keyEditor.Version()}:${r.valueEditor.Version()}:${r.valueEdited ? 1 : 0}`,
          ),
        ].join(",");
        const memoKey = `${changed.Version()}|${I18n.Locale().id}|${Theme.Current().id}|${view.dark}|${saving ? 1 : 0}|${editorVersions}`;

        return view.Memo("acp-agent-dialog", memoKey, () => {
          const onSubmit = view.Handler(() => {
            void submit();
          });

          const title =
            target.mode === "custom"
              ? I18n.T("addCustom")
              : I18n.T(target.mode === "edit" ? "editAgent" : "addPreset", { name: target.originalName });

          const bodyChildren: UiNode[] = [];

          // Name field
          const nameErr = errorFor("name");
          bodyChildren.push(
            ui.col(FIELD_GROUP_STYLE, { key: "acp-field-name" }, [
              ui.text(I18n.T("name"), LABEL_STYLE),
              ui.field({
                key: "acp-input-name",
                editor: nameEditor,
                label: I18n.T("name"),
                size: "large",
                invalid: nameErr !== undefined,
                disabled: saving,
                w: "full",
                onSubmit,
              }),
              nameErr !== undefined ? ui.text(nameErr, ERROR_STYLE) : null,
            ]),
          );

          // Provider ID field (hidden when adding from preset, disabled when editing)
          if (target.mode !== "preset") {
            const idErr = errorFor("id");
            bodyChildren.push(
              ui.col(FIELD_GROUP_STYLE, { key: "acp-field-id" }, [
                ui.text(I18n.T("id"), LABEL_STYLE),
                ui.field({
                  key: "acp-input-id",
                  editor: idEditor,
                  label: I18n.T("id"),
                  size: "large",
                  mono: true,
                  invalid: idErr !== undefined,
                  disabled: target.mode === "edit" || saving,
                  w: "full",
                  onSubmit,
                }),
                idErr !== undefined ? ui.text(idErr, ERROR_STYLE) : ui.text(I18n.T("idHint"), HINT_STYLE),
              ]),
            );
          }

          // Command field
          const cmdErr = errorFor("command");
          bodyChildren.push(
            ui.col(FIELD_GROUP_STYLE, { key: "acp-field-command" }, [
              ui.text(I18n.T("command"), LABEL_STYLE),
              ui.field({
                key: "acp-input-command",
                editor: commandEditor,
                label: I18n.T("command"),
                size: "large",
                mono: true,
                invalid: cmdErr !== undefined,
                disabled: saving,
                w: "full",
                onSubmit,
              }),
              cmdErr !== undefined ? ui.text(cmdErr, ERROR_STYLE) : null,
            ]),
          );

          // Arguments list
          const argsErr = errorFor("args");
          const argNodes: UiNode[] = argRows.map((row, index) =>
            ui.row(ROW_STYLE, { key: `acp-arg-row-${row.rowId}` }, [
              ui.field({
                key: `acp-arg-input-${row.rowId}`,
                editor: row.editor,
                label: I18n.T("arg", { number: index + 1 }),
                placeholder: I18n.T("arg", { number: index + 1 }),
                size: "normal",
                mono: true,
                disabled: saving,
                grow: 1,
                minW: 0,
                onSubmit,
              }),
              ui.iconButton({
                key: `acp-arg-del-${row.rowId}`,
                icon: "trash",
                variant: "ghost-muted",
                size: "small",
                label: I18n.T("removeArg", { number: index + 1 }),
                disabled: saving,
                onPress: view.Handler(() => {
                  releaseArgRow(row);
                  argRows = argRows.filter((entry) => entry.rowId !== row.rowId);
                  notify();
                }),
              }),
            ]),
          );

          bodyChildren.push(
            ui.col({ key: "acp-field-args", w: "full", gap: 6 }, [
              ui.text(I18n.T("args"), LABEL_STYLE),
              ...argNodes,
              ui.row({ w: "full", justify: "start" }, [
                ui.button({
                  key: "acp-add-arg",
                  text: I18n.T("addArg"),
                  icon: "plus",
                  variant: "ghost-muted",
                  size: "small",
                  disabled: saving,
                  onPress: view.Handler(() => {
                    const row = makeArgRow("");
                    argRows = [...argRows, row];
                    notify();
                    focusAfterRender(row.editor, () => argRows.includes(row));
                  }),
                }),
              ]),
              argsErr !== undefined ? ui.text(argsErr, ERROR_STYLE) : null,
            ]),
          );

          // Environment variables list
          const envErr = errorFor("env");
          const envNodes: UiNode[] = envRows.map((row, index) => {
            const isSavedUnchanged =
              !row.valueEdited && row.savedKey !== null && row.keyEditor.Text().trim() === row.savedKey;
            return ui.row(ROW_STYLE, { key: `acp-env-row-${row.rowId}` }, [
              ui.field({
                key: `acp-env-key-${row.rowId}`,
                editor: row.keyEditor,
                label: I18n.T("envKey"),
                placeholder: I18n.T("envKey"),
                size: "normal",
                mono: true,
                disabled: saving,
                w: 160,
                shrink: false,
                onSubmit,
              }),
              ui.field({
                key: `acp-env-val-${row.rowId}`,
                editor: row.valueEditor,
                label: I18n.T("envValue"),
                placeholder: isSavedUnchanged ? I18n.T("envSaved") : I18n.T("envValue"),
                size: "normal",
                secure: true,
                disabled: saving,
                grow: 1,
                minW: 0,
                onSubmit,
              }),
              ui.iconButton({
                key: `acp-env-del-${row.rowId}`,
                icon: "trash",
                variant: "ghost-muted",
                size: "small",
                label: I18n.T("removeEnv", { number: index + 1 }),
                disabled: saving,
                onPress: view.Handler(() => {
                  releaseEnvRow(row);
                  envRows = envRows.filter((entry) => entry.rowId !== row.rowId);
                  notify();
                }),
              }),
            ]);
          });

          bodyChildren.push(
            ui.col({ key: "acp-field-env", w: "full", gap: 6 }, [
              ui.text(I18n.T("env"), LABEL_STYLE),
              ...envNodes,
              ui.row({ w: "full", justify: "start" }, [
                ui.button({
                  key: "acp-add-env",
                  text: I18n.T("addEnv"),
                  icon: "plus",
                  variant: "ghost-muted",
                  size: "small",
                  disabled: saving,
                  onPress: view.Handler(() => {
                    const row = makeEnvRow("");
                    envRows = [...envRows, row];
                    notify();
                    focusAfterRender(row.keyEditor, () => envRows.includes(row));
                  }),
                }),
              ]),
              envErr !== undefined ? ui.text(envErr, ERROR_STYLE) : null,
            ]),
          );

          // General non-field error
          if (error !== undefined && error.field === undefined) {
            bodyChildren.push(ui.text(I18n.T(`error.${error.status}`), ERROR_STYLE, { key: "acp-form-error" }));
          }

          return ui.col({ key: "acp-dialog-root", w: "full", shrink: true, minH: 0 }, [
            ui.dialogHeader({ title, wrapTitle: false }),
            ui.divider(),
            ui.col(
              {
                key: "acp-dialog-body",
                w: "full",
                shrink: true,
                minH: 0,
                scrollY: true,
                px: 16,
                py: 14,
                gap: 14,
              },
              bodyChildren,
            ),
            ui.divider(),
            ui.row(
              {
                key: "acp-dialog-footer",
                w: "full",
                shrink: false,
                justify: "end",
                align: "center",
                gap: 8,
                px: 16,
                py: 12,
              },
              [
                ui.button({
                  key: "acp-dialog-cancel",
                  text: I18n.T("cancel"),
                  variant: "ghost",
                  disabled: saving,
                  onPress: view.Handler(() => {
                    dialogGen += 1;
                    resetDialogState();
                    Dialog.Close();
                    notify();
                  }),
                }),
                ui.button({
                  key: "acp-dialog-save",
                  text: I18n.T(target.mode === "edit" ? "save" : "saveEnable"),
                  variant: "contrast",
                  loading: saving,
                  disabled: saving,
                  onPress: onSubmit,
                }),
              ],
            ),
          ]);
        });
      },
    });
  }

  registerDialog();

  I18n.Changed.Connect(() => {
    if (task.signal.aborted) return;
    registerDialog();
  });

  ctx.Disposing.Connect((reason) => {
    dialogGen += 1;
    if (reason === "reload" && currentTarget !== null && !saving && Dialog.IsOpen(AGENT_DIALOG_ID)) {
      // Editor slots belong to the window. The old VM must not erase the new VM's restored draft.
      for (const row of argRows) row.onChange.Disconnect();
      for (const row of envRows) {
        row.onKeyChange.Disconnect();
        row.onValueChange.Disconnect();
      }
    } else {
      resetDialogState();
    }
  });

  return {
    open,
    saveHotState() {
      if (currentTarget === null || saving || !Dialog.IsOpen(AGENT_DIALOG_ID)) return null;
      return {
        target: currentTarget,
        name: nameEditor.Text(),
        id: idEditor.Text(),
        command: commandEditor.Text(),
        args: argRows.map((row) => row.editor.Text()),
        env: envRows.map((row) => ({
          key: row.keyEditor.Text(),
          savedKey: row.savedKey,
          value: row.valueEdited ? row.valueEditor.Text() : null,
        })),
      };
    },
    loadHotState(raw) {
      if (!task.signal.aborted && Dialog.IsOpen(AGENT_DIALOG_ID) && isAgentDraft(raw)) applyDraft(raw);
    },
  };
}
