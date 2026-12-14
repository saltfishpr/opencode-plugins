import { RestrictToVerticalAxis } from "@dnd-kit/abstract/modifiers";
import { Accessibility, AutoScroller, Feedback, PointerActivationConstraints } from "@dnd-kit/dom";
import { RestrictToElement } from "@dnd-kit/dom/modifiers";
import { DragDropProvider, PointerSensor, useDragDropMonitor } from "@dnd-kit/solid";
import { isSortable, useSortable } from "@dnd-kit/solid/sortable";
import { createKeyed, Plugin, SettingsPage, Slot, Store, Style } from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createMemo, createSignal, ErrorBoundary, For, Show, untrack } from "solid-js";

import { Footer, FooterItem, type FooterRenderInput, type FooterSide, type FooterVisibility } from "./contract";
import { Home } from "./home";
import { main } from "./main";

type BuiltinId = "server" | "path" | "branch";

const BUILTIN_IDS: readonly BuiltinId[] = ["server", "path", "branch"];

const Side = Schema.Literals(["left", "right"]);

const ItemOverride = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  side: Schema.optionalKey(Side),
});

const Display = Schema.Struct({
  server: Schema.Boolean,
  path: Schema.Boolean,
  branch: Schema.Boolean,
  fontSize: Schema.Number,
  height: Schema.Number,
  items: Schema.Record(Schema.String, ItemOverride),
  order: Schema.Struct({
    left: Schema.Array(Schema.String),
    right: Schema.Array(Schema.String),
  }),
});

type DisplayState = typeof Display.Type;

const INITIAL_DISPLAY: DisplayState = {
  server: true,
  path: true,
  branch: true,
  fontSize: 11,
  height: 24,
  items: {},
  order: { left: [], right: [] },
};

const FONT_SIZES = [10, 11, 12, 13];
const HEIGHTS = [24, 28, 32, 36];

// The host's "handle" icon is missing in Desktop 2.3.0.
const DRAG_HANDLE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M6 4h0 M10 4h0 M6 8h0 M10 8h0 M6 12h0 M10 12h0" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

const STYLE = `
  .opencode-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
    box-sizing: border-box;
    /*
     * The composer dock above ends with a 12px inset against the window edge. Keeping the bottom inset
     * 8px larger than the top gap makes the text read as visually centered.
     */
    padding: 0 12px 8px;
    font-size: 11px;
    line-height: 16px;
    color: var(--v2-text-text-faint);
  }
  .opencode-footer:not(:has(.opencode-footer__dot, .opencode-footer__text, .opencode-footer__item:not(:empty))) {
    display: none;
  }
  .opencode-footer__side {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .opencode-footer__side--left {
    flex: 1 1 auto;
    overflow: hidden;
  }
  .opencode-footer__side--right {
    flex: 0 1 auto;
    overflow: hidden;
    margin-left: auto;
  }
  .opencode-footer__group {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .opencode-footer__item {
    display: inline-flex;
    align-items: center;
    min-width: 0;
  }
  .opencode-footer__item:empty {
    display: none;
  }
  .opencode-footer__dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--v2-text-text-faint);
  }
  .opencode-footer__dot[data-connected="true"] {
    background: var(--v2-state-fg-success);
  }
  .opencode-footer__text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .opencode-footer__name {
    color: var(--v2-text-text-muted);
  }
  .opencode-footer__path {
    max-width: 36vw;
  }
  .opencode-footer__branch {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--v2-text-text-weak);
  }
  .opencode-footer__separator {
    flex: none;
    color: var(--v2-text-text-faint);
    opacity: 0.6;
  }
  .opencode-footer-preview {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .opencode-footer-preview__title {
    margin: 0;
    padding: 0;
    font-size: 13px;
    font-weight: 530;
    line-height: var(--line-height-compact);
    color: var(--v2-text-text-base);
  }
  .opencode-footer-preview__surface {
    padding: 8px 12px;
    border: 1px solid color-mix(in oklab, currentColor 12%, transparent);
    border-radius: 8px;
    overflow: hidden;
  }
  .opencode-footer-preview__surface .opencode-footer {
    padding: 0;
  }
  .opencode-footer-preview__empty {
    font-size: 11px;
    line-height: 16px;
    color: var(--v2-text-text-faint);
  }
  .opencode-footer-preview__chip {
    display: inline-flex;
    align-items: center;
    padding: 0 6px;
    border-radius: 4px;
    background: color-mix(in oklab, currentColor 10%, transparent);
    color: var(--v2-text-text-muted);
    white-space: nowrap;
  }
  .opencode-footer-settings__controls {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .opencode-footer-settings__row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .opencode-footer-settings__row:not(:last-child) {
    border-bottom: 0.5px solid var(--v2-border-border-base);
  }
  .opencode-footer-settings__row > [data-component="settings-row"] {
    flex: 1;
    min-width: 0;
  }
  .opencode-footer-settings__row[data-dnd-dragging] {
    background: var(--v2-background-bg-layer-01);
    border-color: transparent;
  }
  .opencode-footer-settings__handle {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 4px;
    color: var(--v2-text-text-faint);
    cursor: grab;
    touch-action: none;
    user-select: none;
  }
  .opencode-footer-settings__handle:hover,
  .opencode-footer-settings__handle:focus-visible {
    color: var(--v2-text-text-base);
    background: var(--v2-overlay-simple-overlay-hover);
  }
  .opencode-footer-settings__handle:active {
    cursor: grabbing;
  }
`;

interface OrderPreview {
  side: FooterSide;
  ids: string[];
}

interface ResolvedItem {
  readonly id: string;
  readonly builtin: boolean;
  readonly title: () => string;
  readonly description: () => string | undefined;
  readonly defaultSide: FooterSide;
  readonly defaultOrder: number;
  readonly defaultEnabled: boolean;
  readonly visibility: FooterVisibility;
  readonly source?: FooterItem;
}

function isBuiltinId(id: string): id is BuiltinId {
  return id === "server" || id === "path" || id === "branch";
}

function abbreviate(path: string, home: string) {
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

function rowId(item: ResolvedItem) {
  return item.builtin ? item.id : `item:${item.id}`;
}

export default Plugin.define({
  stores: {
    display: Store.global(Display, INITIAL_DISPLAY),
  },
  icons: {
    dragHandle: DRAG_HANDLE_ICON,
  },
  i18n: {
    en: {
      connected: "Connected",
      disconnected: "Disconnected",
      "settings.title": "Footer",
      "settings.description": "Choose what the window footer shows and where each item appears.",
      "settings.reset": "Reset defaults",
      "settings.section.left": "Left",
      "settings.section.right": "Right",
      "settings.side": "Side",
      "settings.side.left": "Left",
      "settings.side.right": "Right",
      "settings.reorder": "Drag or use ↑ and ↓ to reorder",
      "settings.server": "Server",
      "settings.server.description": "The connection status dot and the server name.",
      "settings.path": "Workspace path",
      "settings.path.description": "The session's workspace directory, folded to ~ under your home directory.",
      "settings.branch": "Git branch",
      "settings.branch.description": "The current branch of the workspace repository.",
      "settings.preview": "Preview",
      "settings.preview.empty": "The footer is hidden while every item is off.",
      "settings.size": "Size",
      "settings.fontSize": "Font size",
      "settings.fontSize.description": "Text size of the footer.",
      "settings.height": "Height",
      "settings.height.description": "Height of the footer bar.",
    },
    zh: {
      connected: "已连接",
      disconnected: "未连接",
      "settings.title": "页脚",
      "settings.description": "选择窗口底部显示的内容以及各组件的位置和顺序。",
      "settings.reset": "恢复默认",
      "settings.section.left": "左侧",
      "settings.section.right": "右侧",
      "settings.side": "显示位置",
      "settings.side.left": "左侧",
      "settings.side.right": "右侧",
      "settings.reorder": "拖动或按 ↑ ↓ 键调整顺序",
      "settings.server": "服务器",
      "settings.server.description": "连接状态圆点和 server 名称。",
      "settings.path": "工作区路径",
      "settings.path.description": "会话的工作区目录，位于用户目录下时折叠为 ~。",
      "settings.branch": "Git 分支",
      "settings.branch.description": "工作区仓库的当前分支。",
      "settings.preview": "预览",
      "settings.preview.empty": "所有组件关闭后，窗口底部不显示任何内容。",
      "settings.size": "尺寸",
      "settings.fontSize": "字体大小",
      "settings.fontSize.description": "页脚文字的字号。",
      "settings.height": "高度",
      "settings.height.description": "页脚栏的高度。",
    },
  },
  setup(ctx) {
    const [home, setHome] = createSignal("");
    const display = ctx.stores.display;

    void ctx
      .main(Home)
      .read()
      .then(
        (value) => {
          if (!ctx.signal.aborted) setHome(value);
        },
        () => {},
      );

    // The app syncs the routed location's VCS data on its own; this covers a session whose location has not
    // loaded yet, and a window that mounts after the app has already switched branches.
    createKeyed(
      () => {
        const session = ctx.sessions.current();
        return session ? { data: session.server.data, directory: session.directory } : undefined;
      },
      (key) => void key.data.location.vcs.sync({ directory: key.directory }).catch(() => {}),
      { equals: (previous, next) => previous.data === next.data && previous.directory === next.directory },
    );

    const session = () => ctx.sessions.current();
    const screen = () => ctx.screen.current();
    const server = () => session()?.server;
    const directory = () => {
      const current = session();
      return current ? abbreviate(current.directory, home()) : undefined;
    };
    const branch = () => {
      const current = session();
      return current
        ? current.server.data.location.vcs.info({ directory: current.directory })?.branch.current
        : undefined;
    };
    const renderInput: FooterRenderInput = {
      get session() {
        return session();
      },
      get screen() {
        return screen();
      },
    };
    const footerStyle = () => ({
      height: `${display.value.height}px`,
      "font-size": `${display.value.fontSize}px`,
    });

    const builtinItems: readonly ResolvedItem[] = BUILTIN_IDS.map((id, index) => ({
      id,
      builtin: true,
      title: () => ctx.t(`settings.${id}`),
      description: () => ctx.t(`settings.${id}.description`),
      defaultSide: "left",
      defaultOrder: index,
      defaultEnabled: true,
      visibility: "session",
    }));

    const allItems = createMemo(() => {
      const seen = new Set<string>(BUILTIN_IDS);
      const list: ResolvedItem[] = [...builtinItems];
      for (const item of ctx.list(FooterItem)) {
        if (!item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        list.push({
          id: item.id,
          builtin: false,
          title: () => {
            try {
              return item.title || item.id;
            } catch {
              return item.id;
            }
          },
          description: () => {
            try {
              return item.description;
            } catch {
              return undefined;
            }
          },
          defaultSide: item.side ?? "right",
          defaultOrder: item.order ?? 0,
          defaultEnabled: item.defaultEnabled ?? true,
          visibility: item.visibility ?? "session",
          source: item,
        });
      }
      return list;
    });

    const itemMap = createMemo(() => new Map(allItems().map((item) => [item.id, item])));

    const isEnabled = (id: string): boolean => {
      const override = display.value.items[id]?.enabled;
      if (override !== undefined) return override;
      if (isBuiltinId(id)) return display.value[id];
      return itemMap().get(id)?.defaultEnabled ?? true;
    };

    const sideOf = (id: string): FooterSide => {
      const override = display.value.items[id]?.side;
      if (override) return override;
      if (isBuiltinId(id)) return "left";
      return itemMap().get(id)?.defaultSide ?? "right";
    };

    const orderedItems = (side: FooterSide): ResolvedItem[] => {
      const saved = display.value.order[side];
      const rank = new Map(saved.map((id, index) => [id, index]));
      return allItems()
        .map((item, contributionIndex) => ({ item, contributionIndex }))
        .filter(({ item }) => sideOf(item.id) === side)
        .sort((a, b) => {
          const rankA = rank.get(a.item.id);
          const rankB = rank.get(b.item.id);
          if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
          if (rankA !== undefined) return -1;
          if (rankB !== undefined) return 1;
          if (a.item.defaultOrder !== b.item.defaultOrder) return a.item.defaultOrder - b.item.defaultOrder;
          return a.contributionIndex - b.contributionIndex;
        })
        .map(({ item }) => item);
    };

    const leftItems = createMemo(() => orderedItems("left"));
    const rightItems = createMemo(() => orderedItems("right"));

    const canRender = (item: ResolvedItem): boolean => {
      if (!isEnabled(item.id)) return false;
      if (item.visibility === "session" && !session()) return false;
      if (item.id === "path") return Boolean(directory());
      if (item.id === "branch") return Boolean(branch());
      return true;
    };

    const sameIds = (previous: readonly string[], next: readonly string[]) =>
      previous.length === next.length && previous.every((id, index) => id === next[index]);

    const leftRenderIds = createMemo(
      () =>
        leftItems()
          .filter(canRender)
          .map((item) => item.id),
      undefined,
      { equals: sameIds },
    );
    const rightRenderIds = createMemo(
      () =>
        rightItems()
          .filter(canRender)
          .map((item) => item.id),
      undefined,
      { equals: sameIds },
    );

    const isCustomized = createMemo(() => {
      const value = display.value;
      return (
        value.server !== INITIAL_DISPLAY.server ||
        value.path !== INITIAL_DISPLAY.path ||
        value.branch !== INITIAL_DISPLAY.branch ||
        value.fontSize !== INITIAL_DISPLAY.fontSize ||
        value.height !== INITIAL_DISPLAY.height ||
        Object.keys(value.items).length > 0 ||
        value.order.left.length > 0 ||
        value.order.right.length > 0
      );
    });

    const setEnabled = (item: ResolvedItem, enabled: boolean) => {
      display.update((draft) => {
        const current = draft.items[item.id];
        const entry: { enabled?: boolean; side?: FooterSide } = {};
        if (current?.side !== undefined) entry.side = current.side;
        if (enabled !== item.defaultEnabled) entry.enabled = enabled;
        if (Object.keys(entry).length === 0) delete draft.items[item.id];
        else draft.items[item.id] = entry;
        if (isBuiltinId(item.id)) draft[item.id] = enabled;
      });
    };

    const setSide = (item: ResolvedItem, targetSide: FooterSide) => {
      const sourceSide = sideOf(item.id);
      if (sourceSide === targetSide) return;
      const targetActiveIds = (targetSide === "left" ? leftItems() : rightItems()).map((entry) => entry.id);
      display.update((draft) => {
        const current = draft.items[item.id];
        const entry: { enabled?: boolean; side?: FooterSide } = {};
        if (current?.enabled !== undefined) entry.enabled = current.enabled;
        if (targetSide !== item.defaultSide) entry.side = targetSide;
        if (Object.keys(entry).length === 0) delete draft.items[item.id];
        else draft.items[item.id] = entry;
        draft.order[sourceSide] = draft.order[sourceSide].filter((id) => id !== item.id);
        const existingTarget = draft.order[targetSide].filter((id) => id !== item.id);
        const unseenTarget = targetActiveIds.filter((id) => id !== item.id && !existingTarget.includes(id));
        draft.order[targetSide] = [...existingTarget, ...unseenTarget, item.id];
      });
    };

    const reorderedIds = (side: FooterSide, id: string, nextIndex: number) => {
      const reordered = (side === "left" ? leftItems() : rightItems()).map((entry) => entry.id);
      const index = reordered.indexOf(id);
      if (index < 0 || index === nextIndex || nextIndex < 0 || nextIndex >= reordered.length) return;
      reordered.splice(index, 1);
      reordered.splice(nextIndex, 0, id);
      return reordered;
    };

    const moveItem = (side: FooterSide, id: string, nextIndex: number) => {
      const reordered = reorderedIds(side, id, nextIndex);
      if (!reordered) return;
      display.update((draft) => {
        // Replace active ids in place so ids of unloaded plugins keep their slots and order.
        const merged: string[] = [];
        let cursor = 0;
        for (const entryId of new Set(draft.order[side])) {
          if (!itemMap().has(entryId)) merged.push(entryId);
          else if (sideOf(entryId) === side) merged.push(reordered[cursor++]);
        }
        draft.order[side] = [...merged, ...reordered.slice(cursor)];
      });
    };

    const resetAll = () => {
      display.set({
        ...INITIAL_DISPLAY,
        items: {},
        order: { left: [], right: [] },
      });
    };

    ctx.provide(Footer, {
      isEnabled,
      side: sideOf,
    });

    ctx.add(Style, STYLE);
    ctx.add(SettingsPage, {
      id: "opencode-footer",
      icon: "layout-bottom",
      get title() {
        return ctx.t("settings.title");
      },
      get entries() {
        return [
          ...allItems().map((item) => ({
            id: rowId(item),
            title: item.title(),
            description: item.description(),
          })),
          { id: "font-size", title: ctx.t("settings.fontSize"), description: ctx.t("settings.fontSize.description") },
          { id: "height", title: ctx.t("settings.height"), description: ctx.t("settings.height.description") },
        ];
      },
      render: () => <FooterSettings />,
    });
    ctx.add(Slot, {
      at: "window.bottom",
      // Home and a new session already show the project, branch, and directory beside the composer;
      // external items with visibility "always" can still opt in to rendering there.
      render: () => (
        <Show when={leftRenderIds().length > 0 || rightRenderIds().length > 0}>
          <FooterBar leftIds={leftRenderIds()} rightIds={rightRenderIds()} />
        </Show>
      ),
    });

    function BuiltinContent(props: { id: BuiltinId; preview?: boolean }) {
      const connected = () => (props.preview ? true : (server()?.connected ?? false));
      const serverName = () => (props.preview ? "Local" : (server()?.name ?? "opencode"));
      const pathText = () => (props.preview ? "~/repos/my-app" : directory());
      const branchText = () => (props.preview ? "main" : branch());

      return (
        <>
          <Show when={props.id === "server"}>
            <span class="opencode-footer__group">
              <span
                class="opencode-footer__dot"
                data-connected={connected() ? "true" : "false"}
                aria-label={ctx.t(connected() ? "connected" : "disconnected")}
              />
              <span class="opencode-footer__text opencode-footer__name">{serverName()}</span>
            </span>
          </Show>
          <Show when={props.id === "path" ? pathText() : undefined}>
            {(path) => <span class="opencode-footer__text opencode-footer__path">{path()}</span>}
          </Show>
          <Show when={props.id === "branch" ? branchText() : undefined}>
            {(name) => (
              <span class="opencode-footer__text opencode-footer__branch">
                <ctx.ui.Icon name="branch" size="small" />
                {name()}
              </span>
            )}
          </Show>
        </>
      );
    }

    function FooterEntry(props: { id: string; showSeparator: boolean; preview?: boolean }) {
      const external = () => itemMap().get(props.id)?.source;

      return (
        <>
          <Show when={props.showSeparator}>
            <span class="opencode-footer__separator">·</span>
          </Show>
          <Show
            when={external()}
            keyed
            fallback={
              <Show when={isBuiltinId(props.id)}>
                <BuiltinContent id={props.id as BuiltinId} preview={props.preview} />
              </Show>
            }
          >
            {(source) => {
              const preview = source.preview;

              return (
                <span class="opencode-footer__item">
                  <ErrorBoundary
                    fallback={(error) => {
                      console.error(`[opencode-footer] Failed to render item "${source.id}"`, error);
                      return null;
                    }}
                  >
                    {props.preview ? (
                      preview ? (
                        untrack(() => preview({}))
                      ) : (
                        <span class="opencode-footer-preview__chip">{source.title || source.id}</span>
                      )
                    ) : (
                      untrack(() => source.render(renderInput))
                    )}
                  </ErrorBoundary>
                </span>
              );
            }}
          </Show>
        </>
      );
    }

    function FooterSideList(props: { side: FooterSide; ids: readonly string[]; preview?: boolean }) {
      const showSeparator = (index: number, id: string) => {
        if (index === 0 || !isBuiltinId(id)) return false;
        const previousId = props.ids[index - 1];
        return previousId !== undefined && isBuiltinId(previousId);
      };

      return (
        <Show when={props.ids.length > 0}>
          <div class={`opencode-footer__side opencode-footer__side--${props.side}`}>
            <For each={props.ids}>
              {(id, index) => (
                <FooterEntry id={id} showSeparator={showSeparator(index(), id)} preview={props.preview} />
              )}
            </For>
          </div>
        </Show>
      );
    }

    function FooterBar(props: { leftIds: readonly string[]; rightIds: readonly string[]; preview?: boolean }) {
      return (
        <div class="opencode-footer" style={footerStyle()}>
          <FooterSideList side="left" ids={props.leftIds} preview={props.preview} />
          <FooterSideList side="right" ids={props.rightIds} preview={props.preview} />
        </div>
      );
    }

    function FooterPreview(props: { order?: OrderPreview }) {
      const previewIds = (side: FooterSide) => {
        const ids =
          props.order?.side === side
            ? props.order.ids
            : (side === "left" ? leftItems() : rightItems()).map((item) => item.id);
        return ids.filter(isEnabled);
      };
      const leftPreviewIds = createMemo(() => previewIds("left"), undefined, { equals: sameIds });
      const rightPreviewIds = createMemo(() => previewIds("right"), undefined, { equals: sameIds });
      const empty = () => leftPreviewIds().length === 0 && rightPreviewIds().length === 0;

      return (
        <div class="opencode-footer-preview">
          <h3 class="opencode-footer-preview__title">{ctx.t("settings.preview")}</h3>
          <div class="opencode-footer-preview__surface">
            <Show
              when={!empty()}
              fallback={<span class="opencode-footer-preview__empty">{ctx.t("settings.preview.empty")}</span>}
            >
              <FooterBar leftIds={leftPreviewIds()} rightIds={rightPreviewIds()} preview />
            </Show>
          </div>
        </div>
      );
    }

    function SideSettingsSection(props: {
      side: FooterSide;
      items: readonly ResolvedItem[];
      onPreview: (order: OrderPreview | undefined) => void;
    }) {
      const ui = ctx.ui;
      let list!: HTMLDivElement;
      const sideOptions = () => [
        { value: "left" as const, label: ctx.t("settings.side.left") },
        { value: "right" as const, label: ctx.t("settings.side.right") },
      ];

      return (
        <Show when={props.items.length > 0}>
          <ui.SettingsSection title={ctx.t(`settings.section.${props.side}`)}>
            <DragDropProvider
              sensors={[
                PointerSensor.configure({
                  activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })],
                }),
              ]}
              modifiers={[RestrictToVerticalAxis, RestrictToElement.configure({ element: () => list })]}
              plugins={(defaults) => [
                ...defaults.filter(
                  (plugin) => plugin !== Accessibility && plugin !== AutoScroller && plugin !== Feedback,
                ),
                AutoScroller.configure({ acceleration: 8, threshold: { x: 0, y: 0.05 } }),
                Feedback.configure({ dropAnimation: null }),
              ]}
              onDragEnd={({ operation, canceled }) => {
                props.onPreview(undefined);
                if (canceled || !isSortable(operation.source)) return;
                moveItem(props.side, String(operation.source.id), operation.source.index);
              }}
            >
              <SortableRows />
            </DragDropProvider>
          </ui.SettingsSection>
        </Show>
      );

      function SortableRows() {
        // The provider's onDragOver would replace the DOM position Solid needs to restore before committing the order.
        useDragDropMonitor({
          onDragOver({ operation }) {
            const { source, target } = operation;
            if (!source || !isSortable(target)) return;
            const ids = reorderedIds(props.side, String(source.id), target.index);
            props.onPreview(ids ? { side: props.side, ids } : undefined);
          },
        });

        return (
          <div ref={list}>
            <For each={props.items}>
              {(item, index) => {
                const sortable = useSortable({
                  id: item.id,
                  get index() {
                    return index();
                  },
                  get disabled() {
                    return props.items.length < 2;
                  },
                });
                return (
                  <div ref={sortable.ref} class="opencode-footer-settings__row">
                    <Show when={props.items.length > 1}>
                      <ui.Tooltip value={ctx.t("settings.reorder")}>
                        <span
                          class="opencode-footer-settings__handle"
                          ref={sortable.handleRef}
                          tabIndex={0}
                          role="group"
                          aria-label={`${item.title()} · ${ctx.t("settings.reorder")}`}
                          aria-keyshortcuts="ArrowUp ArrowDown"
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                            event.preventDefault();
                            moveItem(props.side, item.id, index() + (event.key === "ArrowUp" ? -1 : 1));
                            event.currentTarget.focus();
                          }}
                        >
                          <ui.Icon name={ctx.icons.dragHandle} size="normal" />
                        </span>
                      </ui.Tooltip>
                    </Show>
                    <ui.SettingsRow id={rowId(item)} title={item.title()} description={item.description()}>
                      <div class="opencode-footer-settings__controls">
                        <ui.Select
                          label={ctx.t("settings.side")}
                          options={sideOptions()}
                          value={sideOf(item.id)}
                          onChange={(value) => setSide(item, value)}
                        />
                        <ui.Switch
                          label={item.title()}
                          hideLabel
                          checked={isEnabled(item.id)}
                          onChange={(checked) => setEnabled(item, checked)}
                        />
                      </div>
                    </ui.SettingsRow>
                  </div>
                );
              }}
            </For>
          </div>
        );
      }
    }

    function FooterSettings() {
      const ui = ctx.ui;
      const [preview, setPreview] = createSignal<OrderPreview>();
      return (
        <ui.SettingsLayout
          title={ctx.t("settings.title")}
          description={ctx.t("settings.description")}
          actions={
            <ui.Button variant="ghost-muted" size="normal" icon="reset" disabled={!isCustomized()} onClick={resetAll}>
              {ctx.t("settings.reset")}
            </ui.Button>
          }
        >
          <FooterPreview order={preview()} />
          <SideSettingsSection side="left" items={leftItems()} onPreview={setPreview} />
          <SideSettingsSection side="right" items={rightItems()} onPreview={setPreview} />
          <ui.SettingsSection title={ctx.t("settings.size")}>
            <ui.SettingsRow
              id="font-size"
              title={ctx.t("settings.fontSize")}
              description={ctx.t("settings.fontSize.description")}
            >
              <ui.Select
                label={ctx.t("settings.fontSize")}
                options={FONT_SIZES.map((size) => ({ value: String(size), label: `${size} px` }))}
                value={String(display.value.fontSize)}
                placeholder={`${display.value.fontSize} px`}
                onChange={(value) =>
                  display.update((draft) => {
                    draft.fontSize = Number(value);
                  })
                }
              />
            </ui.SettingsRow>
            <ui.SettingsRow
              id="height"
              title={ctx.t("settings.height")}
              description={ctx.t("settings.height.description")}
            >
              <ui.Select
                label={ctx.t("settings.height")}
                options={HEIGHTS.map((height) => ({ value: String(height), label: `${height} px` }))}
                value={String(display.value.height)}
                placeholder={`${display.value.height} px`}
                onChange={(value) =>
                  display.update((draft) => {
                    draft.height = Number(value);
                  })
                }
              />
            </ui.SettingsRow>
          </ui.SettingsSection>
        </ui.SettingsLayout>
      );
    }
  },
  main,
});
