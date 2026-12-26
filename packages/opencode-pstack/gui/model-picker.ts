import ui from "@opencode/ui";

interface PickerPanel {
  readonly title: string;
  readonly anchorKey: string;
  readonly align: "start" | "end";
  readonly options: readonly ModelPickerOption[];
  readonly onPick: (value: string) => void;
}

export interface ModelPicker {
  open(panel: PickerPanel): void;
  dispose(): void;
}

export interface ModelPickerOption {
  readonly value: string;
  readonly label: string;
  readonly searchText: string;
  readonly isCurrent: boolean;
}

const MODEL_PICKER_POPOVER_ID = "pstack-model-picker";
const PICKER_OPTION_ROW_HEIGHT = 32;
const PICKER_LIST_MAX_HEIGHT = 260;

const PICKER_OPTION_LABEL = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 18,
  color: "text-chrome",
  truncate: true,
  shrink: true,
  minW: 0,
  dir: "ltr",
} as const);

export function createModelPicker(ctx: WindowContext): ModelPicker {
  const I18n = ctx.GetService("I18n");
  const Popover = ctx.GetService("Popover");
  const editor = ctx.CreateEditor("");
  const signal = ctx.CreateSignal();
  let disposed = false;
  let session: PickerPanel | undefined;
  let sessionSeq = 0;
  let query = "";
  let active = 0;

  function isOpen(): boolean {
    return session !== undefined && Popover.IsOpen(MODEL_PICKER_POPOVER_ID);
  }

  function resetActive(currentSession: PickerPanel): void {
    if (query.trim() !== "") {
      active = 0;
      return;
    }
    const currentIndex = currentSession.options.findIndex((option) => option.isCurrent);
    active = currentIndex >= 0 ? currentIndex : 0;
  }

  function moveActive(delta: number): void {
    if (session === undefined) return;
    const filtered = filterPickerOptions(session.options, query);
    if (filtered.length === 0) return;
    const current = Math.min(Math.max(active, 0), filtered.length - 1);
    active = (current + delta + filtered.length) % filtered.length;
    signal.Fire();
  }

  function close(): void {
    if (session === undefined) return;
    session = undefined;
    editor.Blur();
    Popover.Close();
  }

  function pickValue(value: string): void {
    const currentSession = session;
    if (currentSession === undefined) return;
    session = undefined;
    editor.Blur();
    Popover.Close();
    if (disposed) return;
    currentSession.onPick(value);
  }

  function chooseActive(): void {
    const currentSession = session;
    if (currentSession === undefined) return;
    const filtered = filterPickerOptions(currentSession.options, query);
    if (filtered.length === 0) return;
    const chosen = filtered[Math.min(Math.max(active, 0), filtered.length - 1)];
    if (chosen !== undefined) pickValue(chosen.value);
  }

  function open(panel: PickerPanel): void {
    editor.SetText("");
    session = panel;
    sessionSeq++;
    query = "";
    resetActive(panel);
    Popover.Open({
      id: MODEL_PICKER_POPOVER_ID,
      anchorKey: panel.anchorKey,
      triggerKey: panel.anchorKey,
      side: "bottom",
      align: panel.align,
      gap: 4,
    });
    signal.Fire();
    editor.Focus();
    task.defer(() => {
      if (disposed || session !== panel || !Popover.IsOpen(MODEL_PICKER_POPOVER_ID)) return;
      if (!editor.Focused()) editor.Focus();
    });
  }

  function renderPanel(): UiNode | null {
    const currentSession = session;
    if (currentSession === undefined) return null;
    const filtered = filterPickerOptions(currentSession.options, query);
    const clampedActive = filtered.length === 0 ? 0 : Math.min(Math.max(active, 0), filtered.length - 1);
    const totalHeight = filtered.length * PICKER_OPTION_ROW_HEIGHT;
    const children: UiNode[] = [
      ui.field({
        key: "pstack-model-picker-search",
        editor,
        w: "full",
        shrink: false,
        icon: "magnifying-glass",
        clearable: query !== "",
        placeholder: I18n.T("model.searchPlaceholder"),
        label: I18n.T("model.searchLabel"),
        keys: ["ArrowDown", "ArrowUp", "Escape"],
      }),
    ];

    if (filtered.length === 0) {
      children.push(
        ui.text(I18n.T("model.empty"), {
          key: "pstack-model-picker-empty",
          size: 12,
          weight: "regular",
          lineHeight: 16,
          color: "text-muted",
          wrap: true,
          role: "status",
          px: 8,
          py: 8,
        }),
      );
    } else {
      children.push(
        ui.listbox(
          {
            key: "pstack-model-picker-list",
            label: currentSession.title,
            w: "full",
            shrink: true,
            minH: 0,
            maxH: PICKER_LIST_MAX_HEIGHT,
          },
          [
            ui.virtualList({
              key: "pstack-model-picker-rows",
              w: "full",
              h: Math.min(totalHeight, PICKER_LIST_MAX_HEIGHT),
              shrink: true,
              minH: 0,
              count: filtered.length,
              estimatedRowHeight: PICKER_OPTION_ROW_HEIGHT,
              version: `${sessionSeq}|${query}|${clampedActive}`,
              rowKey: (index) => `option-${filtered[index]?.value ?? String(index)}`,
              scrollToIndex: clampedActive,
              renderRow: (index) => {
                const option = filtered[index];
                if (option === undefined) return ui.box({ key: `pstack-model-picker-row-${index}` });
                const current = option.isCurrent ? `, ${I18n.T("model.currentBadge")}` : "";
                return ui.option(
                  {
                    key: `option-${option.value}`,
                    selected: index === clampedActive,
                    focusable: false,
                    label: `${option.label}${current}`,
                    w: "full",
                    h: PICKER_OPTION_ROW_HEIGHT,
                    px: 8,
                    gap: 8,
                    radius: 6,
                    direction: "row",
                    align: "center",
                    hover: "surface-hover",
                    hoverTransition: "instant",
                    onPress: () => {
                      pickValue(option.value);
                    },
                  },
                  [
                    ui.text(option.label, PICKER_OPTION_LABEL, { key: `option-${option.value}-name`, grow: 1 }),
                    option.isCurrent
                      ? ui.icon("check", {
                          key: `option-${option.value}-check`,
                          size: 14,
                          color: "icon-base",
                          shrink: false,
                        })
                      : null,
                  ],
                );
              },
            }),
          ],
        ),
      );
    }

    return ui.col(
      {
        key: "pstack-model-picker-card",
        w: 360,
        pad: 6,
        gap: 6,
        radius: 10,
        fill: "surface-1",
        shadow: "floating",
      },
      children,
    );
  }

  ctx.AddPopover({
    id: MODEL_PICKER_POPOVER_ID,
    render: () => renderPanel(),
  });

  const changedConn = editor.Changed.Connect((text) => {
    if (!isOpen() || session === undefined) return;
    query = text;
    resetActive(session);
    signal.Fire();
  });

  const keyPressedConn = editor.KeyPressed.Connect((key) => {
    if (!isOpen()) return;
    if (key === "ArrowDown") {
      moveActive(1);
      return;
    }
    if (key === "ArrowUp") {
      moveActive(-1);
      return;
    }
    if (key === "Escape") close();
  });

  const submittedConn = editor.Submitted.Connect(() => {
    if (isOpen()) chooseActive();
  });

  return {
    open,
    dispose() {
      disposed = true;
      session = undefined;
      changedConn.Disconnect();
      keyPressedConn.Disconnect();
      submittedConn.Disconnect();
    },
  };
}

function filterPickerOptions(options: readonly ModelPickerOption[], query: string): ModelPickerOption[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...options];
  return options.filter((option) => {
    const haystack = `${option.label}\n${option.searchText}`.toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
