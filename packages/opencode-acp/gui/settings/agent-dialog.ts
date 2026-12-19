import type { AgentInput, AgentView, MutationResult } from "../../src/rpc";

const ui = require("@opencode/ui");

const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;
const AGENT_DIALOG_ID = "acp-agent-form";

interface DialogTarget {
  readonly serverKey: string;
  readonly revision: number;
  readonly mode: "custom" | "preset" | "edit";
  readonly originalName: string;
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
}

const LABEL_STYLE = Object.freeze({ size: 12, weight: "medium" as const, color: "text-base" as const });
const HINT_STYLE = Object.freeze({ size: 11, color: "text-muted" as const, wrap: true });
const ERROR_STYLE = Object.freeze({ size: 11, color: "status-danger" as const, wrap: true, role: "alert" as const });
const FIELD_GROUP_STYLE = Object.freeze({ w: "full" as const, gap: 4 });
const ROW_STYLE = Object.freeze({ w: "full" as const, gap: 8, align: "center" as const });

export function registerAgentDialog(
  ctx: WindowContext,
  save: (target: DialogTarget, input: AgentInput) => Promise<MutationResult>,
) {
  const I18n = ctx.GetService("I18n");
  const Dialog = ctx.GetService("Dialog");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal<[]>();

  // Keep fixed Editor creation order stable across reloads.
  const nameEditor = ctx.CreateEditor("");
  const idEditor = ctx.CreateEditor("");
  const commandEditor = ctx.CreateEditor("");
  // Reuse dynamic Editors across dialog opens and row edits because host Editor slots have no destroy API.
  // Keep secure fields separate: the host keeps masking state on a reused Editor, so a value Editor
  // that once rendered with `secure: true` would mask plain arg and env-key fields.
  const plainEditorPool: Editor[] = [];
  const secureEditorPool: Editor[] = [];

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

  function acquireEditor(initial: string, secure = false): Editor {
    const pool = secure ? secureEditorPool : plainEditorPool;
    const editor = pool.pop() ?? ctx.CreateEditor("");
    // Always overwrite explicitly: after hot reload, host EditorStore::ensure keeps prior slot text.
    editor.SetText(initial);
    return editor;
  }

  function releaseEditor(editor: Editor, secure = false): void {
    clearEditor(editor);
    (secure ? secureEditorPool : plainEditorPool).push(editor);
  }

  function bindErrorClear(editor: Editor, field: string): Connection {
    return editor.Changed.Connect(() => {
      if (error?.field === field) {
        error = undefined;
        notify();
      }
    });
  }

  const staticConns: readonly Connection[] = [
    bindErrorClear(nameEditor, "name"),
    bindErrorClear(idEditor, "id"),
    bindErrorClear(commandEditor, "command"),
  ];

  function releaseArgRow(row: ArgRow): void {
    row.onChange.Disconnect();
    releaseEditor(row.editor);
  }

  function releaseEnvRow(row: EnvRow): void {
    row.onKeyChange.Disconnect();
    row.onValueChange.Disconnect();
    releaseEditor(row.keyEditor);
    releaseEditor(row.valueEditor, true);
  }

  function clearDynamicRows(): void {
    for (const row of argRows) releaseArgRow(row);
    argRows = [];
    for (const row of envRows) releaseEnvRow(row);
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
    return { rowId: nextRowId++, editor, onChange: bindErrorClear(editor, "args") };
  }

  function makeEnvRow(key: string, savedKey: string | null = null): EnvRow {
    const keyEditor = acquireEditor(key);
    const valueEditor = acquireEditor("", true);
    let matchesSaved = savedKey !== null && key.trim() === savedKey;
    const onKeyChange =
      savedKey === null
        ? bindErrorClear(keyEditor, "env")
        : keyEditor.Changed.Connect(() => {
            const nowMatches = keyEditor.Text().trim() === savedKey;
            let dirty = nowMatches !== matchesSaved;
            matchesSaved = nowMatches;
            if (error?.field === "env") {
              error = undefined;
              dirty = true;
            }
            if (dirty) notify();
          });
    return {
      rowId: nextRowId++,
      savedKey,
      keyEditor,
      valueEditor,
      onKeyChange,
      onValueChange: bindErrorClear(valueEditor, "env"),
    };
  }

  function errorFor(field: string): string | undefined {
    if (error?.field !== field) return undefined;
    return error.status === "duplicate" ? I18n.T("error.duplicate") : I18n.T(`field.${field}`);
  }

  function renderTextField(opts: {
    readonly field: "name" | "id" | "command";
    readonly editor: Editor;
    readonly label: string;
    readonly mono?: boolean;
    readonly disabled?: boolean;
    readonly hint?: string;
    readonly onSubmit: UiHandler;
  }): UiNode {
    const err = errorFor(opts.field);
    return ui.col(FIELD_GROUP_STYLE, { key: `acp-field-${opts.field}` }, [
      ui.text(opts.label, LABEL_STYLE),
      ui.field({
        key: `acp-input-${opts.field}`,
        editor: opts.editor,
        label: opts.label,
        size: "large",
        mono: opts.mono,
        invalid: err !== undefined,
        disabled: opts.disabled,
        w: "full",
        onSubmit: opts.onSubmit,
      }),
      err !== undefined ? ui.text(err, ERROR_STYLE) : opts.hint !== undefined ? ui.text(opts.hint, HINT_STYLE) : null,
    ]);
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
      const value = row.valueEditor.Text();
      const kept = row.savedKey !== null && key === row.savedKey && value === "";
      return [key, kept ? null : value] as const;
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

  function open(serverKey: string, revision: number, initial?: AgentInput | AgentView): void {
    const editing = initial !== undefined && "envKeys" in initial;
    const name = initial?.name ?? "";

    dialogGen += 1;
    clearDynamicRows();
    currentTarget = {
      serverKey,
      revision,
      mode: editing ? "edit" : initial !== undefined ? "preset" : "custom",
      originalName: name,
    };
    saving = false;
    error = undefined;

    nameEditor.SetText(name);
    idEditor.SetText(initial?.id ?? "");
    commandEditor.SetText(initial?.command ?? "");
    argRows = (initial?.args ?? []).map(makeArgRow);
    envRows = editing ? initial.envKeys.map((key) => makeEnvRow(key, key)) : [];

    notify();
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
          // The host keeps an open dialog across reload; close it since form drafts are not preserved.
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
          ...envRows.map((r) => `${r.rowId}:${r.keyEditor.Version()}:${r.valueEditor.Version()}`),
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

          const bodyChildren: UiNode[] = [
            renderTextField({
              field: "name",
              editor: nameEditor,
              label: I18n.T("name"),
              disabled: saving,
              onSubmit,
            }),
          ];

          if (target.mode !== "preset") {
            bodyChildren.push(
              renderTextField({
                field: "id",
                editor: idEditor,
                label: I18n.T("id"),
                mono: true,
                disabled: target.mode === "edit" || saving,
                hint: I18n.T("idHint"),
                onSubmit,
              }),
            );
          }

          bodyChildren.push(
            renderTextField({
              field: "command",
              editor: commandEditor,
              label: I18n.T("command"),
              mono: true,
              disabled: saving,
              onSubmit,
            }),
          );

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

          const envErr = errorFor("env");
          const envNodes: UiNode[] = envRows.map((row, index) => {
            const isSavedUnchanged =
              row.savedKey !== null && row.keyEditor.Text().trim() === row.savedKey && row.valueEditor.Text() === "";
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

  ctx.Disposing.Connect(() => {
    dialogGen += 1;
    for (const conn of staticConns) conn.Disconnect();
    resetDialogState();
  });

  return { open };
}
