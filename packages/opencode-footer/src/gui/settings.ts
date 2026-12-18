import { renderFooterBar } from "./bar";
import {
  createInitialDisplay,
  FONT_SIZES,
  getOrderedIds,
  HEIGHTS,
  isBuiltinId,
  isCustomized,
  moveItem,
  normalizeDisplay,
  setFontSize,
  setFooterEnabled,
  setHeight,
  setItemEnabled,
  type BuiltinId,
  type DisplayState,
  type FooterSide,
  type ItemMove,
} from "./state";

const ui = require("@opencode/ui");

const DND_GROUP = "opencode-footer.items";

function pixelOption(value: number): UiSelectOption {
  return { value: String(value), label: `${value} px` };
}

const FONT_OPTIONS = FONT_SIZES.map(pixelOption);
const HEIGHT_OPTIONS = HEIGHTS.map(pixelOption);

const HANDLE_STYLE = Object.freeze({
  w: 24,
  h: 24,
  center: true,
  radius: 4,
  hover: "surface-hover" as const,
  cursor: "grab" as const,
});

const ROW_WRAPPER_STYLE = Object.freeze({
  w: "full" as const,
  align: "center" as const,
  gap: 8,
  pl: 8,
  minW: 0,
});

const CONTROLS_STYLE = Object.freeze({
  align: "center" as const,
  gap: 8,
  shrink: false,
});

const MOVE_BUTTONS_STYLE = Object.freeze({
  align: "center" as const,
  gap: 2,
});

const PREVIEW_SECTION_STYLE = Object.freeze({
  key: "footer-preview-section",
  gap: 8,
  w: "full" as const,
});

const PREVIEW_HEADING_STYLE = Object.freeze({
  size: 13,
  weight: "medium" as const,
  lineHeight: 16,
  color: "text-chrome" as const,
});

const PREVIEW_EMPTY_STYLE = Object.freeze({
  size: 12,
  weight: "regular" as const,
  lineHeight: 16,
  color: "text-faint" as const,
  wrap: true,
});

const EMPTY_DROP_ROW_STYLE = Object.freeze({
  w: "full" as const,
  px: 16,
  py: 12,
  align: "center" as const,
});

const EMPTY_DROP_TEXT_STYLE = Object.freeze({
  size: 13,
  weight: "regular" as const,
  lineHeight: 18,
  color: "text-muted" as const,
  wrap: true,
});

const SETTINGS_ROOT_STYLE = Object.freeze({
  key: "footer-settings-root",
  w: "full" as const,
  gap: 32,
});

export function registerFooterSettings(ctx: WindowContext, displayStore: StoreValue<DisplayState>): void {
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const uiChanged = ctx.CreateSignal();

  let disposed = false;
  let dragPreview: ItemMove | undefined;

  const setDragPreview = (next: ItemMove | undefined) => {
    if (
      dragPreview?.id === next?.id &&
      dragPreview?.side === next?.side &&
      dragPreview?.target?.id === next?.target?.id &&
      dragPreview?.target?.placement === next?.target?.placement
    ) {
      return;
    }
    dragPreview = next;
    uiChanged.Fire();
  };

  const readState = (): DisplayState => normalizeDisplay(displayStore.Get());

  const commitMove = (move: ItemMove) => displayStore.Set(moveItem(readState(), move));

  const itemTitle = (id: BuiltinId) => I18n.T(`settings.${id}`);
  const itemDescription = (id: BuiltinId) => I18n.T(`settings.${id}.description`);

  const renderPreviewCard = (view: View, state: DisplayState): UiNode => {
    const effective = dragPreview ? moveItem(state, dragPreview) : state;

    const previewBar = renderFooterBar(
      {
        preview: true,
        state: effective,
        t: (key) => I18n.T(key),
      },
      view,
    );

    return ui.col(PREVIEW_SECTION_STYLE, [
      ui.text(I18n.T("settings.preview"), PREVIEW_HEADING_STYLE),
      ui.frame(
        {
          key: "footer-preview-surface",
          w: "full",
          px: 12,
          py: 8,
          radius: 8,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          clip: true,
        },
        [previewBar ?? ui.text(I18n.T("settings.preview.empty"), PREVIEW_EMPTY_STYLE)],
      ),
    ]);
  };

  const renderSideSection = (view: View, state: DisplayState, side: FooterSide): UiNode => {
    const ids = getOrderedIds(state, side);
    const sideOptions: UiSelectOption[] = [
      { value: "left", label: I18n.T("settings.side.left") },
      { value: "right", label: I18n.T("settings.side.right") },
    ];

    const dropZone = (row: UiNode, targetId?: BuiltinId) => {
      const move = (id: BuiltinId, placement: UiEvent["placement"]): ItemMove => ({
        id,
        side,
        target: targetId ? { id: targetId, placement: placement === "before" ? "before" : "after" } : undefined,
      });
      return ui.dropZone(
        {
          key: targetId ? `footer-drop-${targetId}` : `footer-empty-drop-${side}`,
          group: DND_GROUP,
          w: "full",
          onDragOver: view.Handler(({ data, placement }) => {
            if (isBuiltinId(data)) setDragPreview(data === targetId ? undefined : move(data, placement));
          }),
          onDrop: view.Handler(({ data, placement }) => {
            setDragPreview(undefined);
            if (isBuiltinId(data)) commitMove(move(data, placement));
          }),
        },
        [row],
      );
    };

    const rows: UiNode[] =
      ids.length === 0
        ? [dropZone(ui.row(EMPTY_DROP_ROW_STYLE, [ui.text(I18n.T("settings.section.empty"), EMPTY_DROP_TEXT_STYLE)]))]
        : ids.map((id, index) => {
            const title = itemTitle(id);
            const config = state.items[id];
            const previous = ids[index - 1];
            const next = ids[index + 1];

            const handle = ui.dragItem(
              {
                key: `footer-drag-${id}`,
                group: DND_GROUP,
                data: id,
                label: title,
                help: I18n.T("settings.reorder"),
                onDragStart: view.Handler(() => {
                  setDragPreview(undefined);
                }),
                onDragEnd: view.Handler(() => {
                  setDragPreview(undefined);
                }),
              },
              [ui.box(HANDLE_STYLE, [ui.icon("drag-handle", { size: 14, color: "icon-weak" })])],
            );

            const moveControls =
              ids.length > 1
                ? ui.row(MOVE_BUTTONS_STYLE, [
                    ui.iconButton({
                      key: `footer-move-up-${id}`,
                      icon: "chevron-up",
                      variant: "ghost-muted",
                      size: "small",
                      label: `${title} · ${I18n.T("settings.moveUp")}`,
                      help: I18n.T("settings.moveUp"),
                      disabled: !previous,
                      onPress: view.Handler(() => {
                        if (!previous) return;
                        commitMove({ id, side, target: { id: previous, placement: "before" } });
                      }),
                    }),
                    ui.iconButton({
                      key: `footer-move-down-${id}`,
                      icon: "chevron-down",
                      variant: "ghost-muted",
                      size: "small",
                      label: `${title} · ${I18n.T("settings.moveDown")}`,
                      help: I18n.T("settings.moveDown"),
                      disabled: !next,
                      onPress: view.Handler(() => {
                        if (!next) return;
                        commitMove({ id, side, target: { id: next, placement: "after" } });
                      }),
                    }),
                  ])
                : null;

            const controls = ui.row(CONTROLS_STYLE, [
              moveControls,
              ui.select({
                key: `footer-side-${id}`,
                label: I18n.T("settings.side", { item: title }),
                options: sideOptions,
                value: config.side,
                onChange: view.Handler((ev) => {
                  if ((ev.value === "left" || ev.value === "right") && ev.value !== side) {
                    commitMove({ id, side: ev.value });
                  }
                }),
              }),
              ui.switch({
                key: `footer-toggle-${id}`,
                label: title,
                checked: config.enabled,
                onChange: view.Handler((ev) => {
                  if (typeof ev.checked === "boolean") {
                    displayStore.Set(setItemEnabled(readState(), id, ev.checked));
                  }
                }),
              }),
            ]);

            return dropZone(
              ui.row(ROW_WRAPPER_STYLE, [
                handle,
                ui.box({ grow: 1, shrink: true, minW: 0 }, [
                  ui.settingsRow(
                    {
                      key: `footer-row-${id}`,
                      id,
                      title,
                      description: itemDescription(id),
                    },
                    controls,
                  ),
                ]),
              ]),
              id,
            );
          });

    return ui.settingsList(
      {
        key: `footer-section-${side}`,
        title: I18n.T(`settings.section.${side}`),
      },
      rows,
    );
  };

  const registerPage = () => {
    ctx.AddSettingsPage({
      id: "opencode-footer",
      icon: "layout-bottom",
      title: I18n.T("settings.title"),
      description: I18n.T("settings.description"),
      entries: [
        {
          id: "visible",
          title: I18n.T("settings.visible"),
          description: I18n.T("settings.visible.description"),
          keywords: "footer status bar bottom show hide toggle",
        },
        {
          id: "server",
          title: I18n.T("settings.server"),
          description: I18n.T("settings.server.description"),
          keywords: "footer server status connection",
        },
        {
          id: "path",
          title: I18n.T("settings.path"),
          description: I18n.T("settings.path.description"),
          keywords: "footer path directory workspace home",
        },
        {
          id: "branch",
          title: I18n.T("settings.branch"),
          description: I18n.T("settings.branch.description"),
          keywords: "footer git branch vcs",
        },
        {
          id: "font-size",
          title: I18n.T("settings.fontSize"),
          description: I18n.T("settings.fontSize.description"),
          keywords: "footer font size text",
        },
        {
          id: "height",
          title: I18n.T("settings.height"),
          description: I18n.T("settings.height.description"),
          keywords: "footer height bar size",
        },
      ],
      renderActions(view) {
        return ui.button({
          key: "footer-reset-defaults",
          text: I18n.T("settings.reset"),
          icon: "reset",
          variant: "ghost-muted",
          size: "small",
          disabled: !isCustomized(readState()),
          onPress: view.Handler(() => {
            setDragPreview(undefined);
            displayStore.Set(createInitialDisplay());
          }),
        });
      },
      render(view) {
        const state = readState();
        const previewVersion = [
          displayStore.Version(),
          uiChanged.Version(),
          I18n.Locale().id,
          Theme.Current().id,
          view.dark,
        ].join(":");

        return ui.col(SETTINGS_ROOT_STYLE, [
          view.Memo("footer-settings-preview", previewVersion, () => renderPreviewCard(view, state)),
          ui.settingsList({ key: "footer-section-general" }, [
            ui.settingsRow(
              {
                key: "footer-row-visible",
                id: "visible",
                title: I18n.T("settings.visible"),
                description: I18n.T("settings.visible.description"),
              },
              ui.switch({
                key: "footer-toggle-visible",
                label: I18n.T("settings.visible"),
                checked: state.enabled,
                onChange: view.Handler((ev) => {
                  if (typeof ev.checked === "boolean") {
                    displayStore.Set(setFooterEnabled(readState(), ev.checked));
                  }
                }),
              }),
            ),
          ]),
          renderSideSection(view, state, "left"),
          renderSideSection(view, state, "right"),
          ui.settingsList(
            {
              key: "footer-section-size",
              title: I18n.T("settings.size"),
            },
            [
              ui.settingsRow(
                {
                  key: "footer-row-font-size",
                  id: "font-size",
                  title: I18n.T("settings.fontSize"),
                  description: I18n.T("settings.fontSize.description"),
                },
                ui.select({
                  key: "footer-select-font-size",
                  label: I18n.T("settings.fontSize"),
                  options: FONT_OPTIONS,
                  value: String(state.fontSize),
                  onChange: view.Handler((ev) => {
                    if (typeof ev.value === "string") {
                      displayStore.Set(setFontSize(readState(), Number(ev.value)));
                    }
                  }),
                }),
              ),
              ui.settingsRow(
                {
                  key: "footer-row-height",
                  id: "height",
                  title: I18n.T("settings.height"),
                  description: I18n.T("settings.height.description"),
                },
                ui.select({
                  key: "footer-select-height",
                  label: I18n.T("settings.height"),
                  options: HEIGHT_OPTIONS,
                  value: String(state.height),
                  onChange: view.Handler((ev) => {
                    if (typeof ev.value === "string") {
                      displayStore.Set(setHeight(readState(), Number(ev.value)));
                    }
                  }),
                }),
              ),
            ],
          ),
        ]);
      },
    });
  };

  registerPage();

  I18n.Changed.Connect(() => {
    if (disposed) return;
    registerPage();
    uiChanged.Fire();
  });

  ctx.Disposing.Connect(() => {
    disposed = true;
  });
}
