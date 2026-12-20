import { ageBucket, pathKey, sessionActivityTime } from "./model";
import type { NavigatorController, Row, Scope } from "./navigator";

const ui = require("@opencode/ui");

export type NavigatorViewDeps = {
  /** The plugin's id; its own icons are named `<id>:<name>`. */
  readonly pluginId: string;
  readonly controller: NavigatorController;
  readonly I18n: I18nService;
};

type SessionRow = Extract<Row, { kind: "session" }>;
type ProjectRow = Extract<Row, { kind: "project" }>;

const FIELD_KEYS = ["ArrowUp", "ArrowDown", "Escape"];
const LIST_KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Enter"];
const HINTS = [
  { keys: ["↑", "↓"], label: "selectHint" },
  { keys: ["←", "→"], label: "expandHint" },
  { keys: ["Enter"], label: "openHint" },
  { keys: ["Esc"], label: "closeHint" },
];
const SKELETON = [0, 1, 2, 3];

const BODY = Object.freeze({ w: "full", grow: 1, shrink: true, minH: 0, px: 16, pb: 12, gap: 10 } as const);
// `DialogSize::Tall` uses `Fit::Content` (`max_h` only, no fixed `h`); giving the root `Tall`'s 600pt cap
// provides a definite viewport for `ui.virtualList` while still shrinking on shorter windows.
const DIALOG_HEIGHT = 600;
const PROJECT_ROW = Object.freeze({
  w: "full",
  minH: 48,
  px: 8,
  py: 6,
  gap: 8,
  radius: 6,
  align: "center",
  hover: "surface-hover",
  press: "surface-press",
  hoverGroup: true,
} as const);
const SESSION_ROW = Object.freeze({
  w: "full",
  minH: 36,
  pl: 56,
  pr: 8,
  py: 6,
  gap: 8,
  radius: 6,
  align: "center",
  hover: "surface-hover",
  press: "surface-press",
  hoverGroup: true,
} as const);
const MORE_ROW = Object.freeze({
  w: "full",
  minH: 28,
  pl: 56,
  pr: 8,
  py: 4,
  radius: 6,
  align: "center",
  hover: "surface-hover",
  press: "surface-press",
} as const);
const COPY = Object.freeze({ grow: 1, shrink: true, minW: 0, gap: 4 });
const TITLE = Object.freeze({ size: 13, weight: 530, lineHeight: 16, color: "text-chrome", truncate: true } as const);
const DESCRIPTION = Object.freeze({ size: 13, lineHeight: 16, color: "text-muted", truncate: true } as const);
const FAINT = Object.freeze({ size: 12, lineHeight: 16, color: "text-faint", tabular: true, noWrap: true } as const);
const ROW_ICON = Object.freeze({ size: 16, color: "icon-weak" } as const);
// No semantic token is transparent; the hovered row's trailing text gives its slot to the action buttons.
const HIDDEN_ON_HOVER = ui.hex("#00000000");
const RIGHT_SLOT = Object.freeze({ minW: 60, h: 28, shrink: false });
const ACTIONS = Object.freeze({ pin: { right: 0, top: 0, bottom: 0 }, gap: 4, align: "center" } as const);
const ACTION_SLOT = Object.freeze({ w: 28, h: 28, center: true });
const CURRENT_BAR = Object.freeze({
  pin: { left: 4, top: 9, bottom: 9 },
  w: 2,
  radius: 1,
  fill: "text-muted",
} as const);
const STATUS_DOT = Object.freeze({ w: 6, h: 6, radius: 3 });
const META_TEXT = Object.freeze({
  size: 12,
  lineHeight: 16,
  color: "text-faint",
  tabular: true,
  noWrap: true,
  hoverGroupColor: HIDDEN_ON_HOVER,
} as const);
const SCOPE_TAB = Object.freeze({ h: 28, px: 8, radius: 6, center: true, role: "tab" } as const);
const KEYCAP = Object.freeze({
  h: 18,
  minW: 18,
  px: 5,
  radius: 4,
  center: true,
  fill: "surface-hover",
  border: "border-weak",
  borderWidth: 1,
} as const);
const KEYCAP_TEXT = Object.freeze({
  size: 11,
  weight: 530,
  lineHeight: 14,
  color: "text-muted",
  noWrap: true,
} as const);
const SKELETON_LINE = Object.freeze({ h: 12, radius: 4, fill: "surface-2" } as const);

function formatAge(I18n: I18nService, now: number, timestamp: number): string {
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (!minutes) return I18n.T("now");
  if (minutes < 60) return I18n.RelativeTime(-minutes, "minute");
  if (minutes < 1440) return I18n.RelativeTime(-Math.floor(minutes / 60), "hour");
  return I18n.RelativeTime(-Math.floor(minutes / 1440), "day");
}

function actionButton(
  key: string,
  icon: string,
  label: string,
  running: boolean,
  disabled: boolean,
  onPress: () => void,
): UiNode {
  // `ui.iconButton` has no busy state of its own.
  if (running) return ui.box(ACTION_SLOT, { key, role: "status", label }, [ui.loader({ size: 14 })]);
  return ui.iconButton({ key, icon, label, help: label, variant: "ghost-muted", disabled, onPress });
}

export function renderNavigator(view: View, deps: NavigatorViewDeps): UiNode | null {
  const { pluginId, controller, I18n } = deps;
  const renderCtx = controller.prepareRender(view);

  return view.Memo("ps-navigator", renderCtx.memoKey, () => {
    const T = (key: string, args?: Record<string, unknown>) => I18n.T(key, args);
    // Rows of a virtual list build outside the plugin's render, where a bare name finds only the app's icons.
    const own = (icon: string) => `${pluginId}:${icon}`;
    const frame = controller.buildFrame(renderCtx);
    const { rows, activeIndex, scope, inlineError, op, locked } = frame;
    const { writable, now, themeKey, reducedMotion, queryText } = renderCtx;

    function runningFor(kind: "session" | "project", key: string) {
      if (op?.phase !== "running") return undefined;
      return op.target.kind === kind && op.target.key === key ? op.kind : undefined;
    }

    function rowVersion(row: Row, index: number): string {
      const active = index === activeIndex;
      switch (row.kind) {
        case "project":
          return [
            active,
            row.expanded,
            row.group.entries.length,
            row.group.name,
            row.group.directory,
            frame.serverLabel(row.group) ?? "",
            scope === "hidden",
            runningFor("project", row.group.key) ?? "",
            locked,
            writable.get(row.group.server) ?? false,
          ].join("|");
        case "session": {
          const { entry } = row;
          const { session } = entry;
          const time = sessionActivityTime(session);
          const errorMsg = inlineError?.entryKey === entry.key ? inlineError.message : "";
          return [
            active,
            row.current,
            session.title ?? "",
            session.directory,
            time,
            runningFor("session", entry.key) ?? "",
            locked,
            writable.get(entry.server) ?? false,
            frame.status(entry.server, session) ?? "",
            frame.branch(entry.server, session.directory) ?? "",
            ageBucket(now, time),
            errorMsg,
          ].join("|");
        }
        case "more":
          return `${active}|${row.remaining}`;
      }
    }

    function renderProjectRow(row: ProjectRow, index: number): UiNode {
      const { group } = row;
      const active = index === activeIndex;
      const total = group.entries.length;
      const label = frame.serverLabel(group);
      const canWrite = writable.get(group.server) ?? false;
      const running = runningFor("project", group.key);
      // The highlighted row and a running action keep their buttons on screen without the pointer.
      const pinned = active || running !== undefined;
      const buttons =
        scope === "hidden"
          ? [
              actionButton("restore", own("undo-2"), T("restore"), false, locked, () =>
                controller.restoreProject(group),
              ),
              actionButton("delete", "outline-trash", T("deleteProject"), running === "deleteProject", !canWrite, () =>
                controller.deleteProject(group),
              ),
            ]
          : [
              actionButton("create", own("square-pen"), T("create"), false, !canWrite, () =>
                controller.createSession(group),
              ),
              actionButton("hide", own("eye-off"), T("hideProject"), false, locked, () =>
                controller.hideProject(group),
              ),
            ];
      const node = ui.row(
        PROJECT_ROW,
        { key: row.key, selected: active, role: "button", label: group.name, onPress: () => controller.press(index) },
        [
          ui.icon(row.expanded ? "chevron-down" : "chevron-right", ROW_ICON, { opacity: total ? 1 : 0 }),
          ui.icon("folder", ROW_ICON),
          ui.col(COPY, [
            ui.text(group.name, TITLE, { dir: "auto" }),
            ui.text(group.directory, DESCRIPTION, { help: group.directory, dir: "auto" }),
          ]),
          ui.box(RIGHT_SLOT, [
            pinned
              ? null
              : ui.row({ h: "full", gap: 8, align: "center", justify: "end" }, [
                  label !== undefined ? ui.text(label, META_TEXT, { maxW: 96, truncate: true }) : null,
                  total ? ui.text(String(total), META_TEXT) : null,
                ]),
            ui.row(ACTIONS, { revealOnHover: !pinned }, buttons),
          ]),
        ],
      );
      // Projects sit further apart than the sessions inside them.
      return index > 0 ? ui.col({ key: `gap:${row.key}`, w: "full", pt: 4 }, [node]) : node;
    }

    function renderSessionRow(row: SessionRow, index: number): UiNode {
      const { entry } = row;
      const { session } = entry;
      const active = index === activeIndex;
      const running = runningFor("session", entry.key);
      const pinned = active || running !== undefined;
      const itemStatus = frame.status(entry.server, session);
      const branch = frame.branch(entry.server, session.directory);
      const age = formatAge(I18n, now, sessionActivityTime(session));
      const directory = session.directory;
      const description = branch
        ? { text: branch, help: undefined }
        : pathKey(directory) === pathKey(row.group.directory)
          ? undefined
          : { text: directory, help: directory };
      const title = session.title || T("untitled");
      const canWrite = writable.get(entry.server) ?? false;
      const errorMsg = inlineError?.entryKey === entry.key ? inlineError.message : undefined;
      const sessionNode = ui.row(
        SESSION_ROW,
        {
          key: errorMsg ? `row:${row.key}` : row.key,
          selected: active,
          fill: row.current && !active ? "surface-hover" : undefined,
          role: "button",
          label: title,
          onPress: () => controller.press(index),
        },
        [
          row.current ? ui.box(CURRENT_BAR) : null,
          ui.col(COPY, [
            ui.text(title, TITLE, { dir: "auto" }),
            description ? ui.text(description.text, DESCRIPTION, { help: description.help, dir: "auto" }) : null,
          ]),
          ui.row({ gap: 8, align: "center", shrink: false }, [
            itemStatus
              ? ui.row({ gap: 5, align: "center" }, [
                  ui.box(STATUS_DOT, { fill: itemStatus === "working" ? "accent" : "status-warning" }),
                  ui.text(T(itemStatus), FAINT, { color: "text-muted" }),
                ])
              : null,
            ui.box(RIGHT_SLOT, [
              pinned
                ? null
                : ui.row({ w: "full", h: "full", align: "center", justify: "end" }, [
                    ui.text(age, META_TEXT, { textAlign: "end" }),
                  ]),
              ui.row(ACTIONS, { revealOnHover: !pinned }, [
                actionButton("archive", own("archive"), T("archive"), running === "archive", !canWrite, () =>
                  controller.archiveSession(entry),
                ),
                actionButton("delete", "outline-trash", T("delete"), running === "delete", !canWrite, () =>
                  controller.deleteSession(entry),
                ),
              ]),
            ]),
          ]),
        ],
      );
      if (!errorMsg) return sessionNode;
      return ui.col({ key: row.key, w: "full", gap: 4 }, [
        sessionNode,
        ui.text(errorMsg, {
          key: `error:${entry.key}`,
          role: "alert",
          size: 13,
          color: "status-danger",
          pl: 56,
          pr: 8,
          py: 4,
          wrap: true,
        }),
      ]);
    }

    function renderRow(index: number): UiNode {
      const row = rows[index];
      if (!row) return ui.box({});
      switch (row.kind) {
        case "project":
          return renderProjectRow(row, index);
        case "session":
          return renderSessionRow(row, index);
        case "more": {
          const text = T("more", { count: row.remaining });
          return ui.row(
            MORE_ROW,
            {
              key: row.key,
              selected: index === activeIndex,
              role: "button",
              label: text,
              onPress: () => controller.press(index),
            },
            [ui.text(text, DESCRIPTION)],
          );
        }
      }
    }

    function scopeTab(id: Scope, text: string, disabled = false): UiNode {
      const pressed = scope === id;
      return ui.row(
        SCOPE_TAB,
        {
          key: `scope-${id}`,
          label: text,
          selected: pressed,
          fill: pressed ? "surface-selected" : undefined,
          hover: disabled || pressed ? undefined : "surface-hover",
          press: disabled ? undefined : "surface-press",
          focusable: !disabled,
          disabled,
          opacity: disabled ? 0.5 : 1,
          onPress: disabled ? undefined : () => controller.setScope(id),
        },
        [
          ui.text(text, {
            size: 13,
            lineHeight: 16,
            weight: pressed ? 530 : 440,
            color: pressed ? "text-chrome" : "text-muted",
            noWrap: true,
          }),
        ],
      );
    }

    function renderList(): UiNode {
      if (frame.showSkeleton) {
        const loop = reducedMotion ? undefined : "blink:1.6:0.4";
        return ui.col(
          {
            w: "full",
            grow: 1,
            shrink: true,
            minH: 0,
            clip: true,
            gap: 16,
            pad: 8,
            role: "status",
            label: T("loading"),
          },
          SKELETON.map((item) =>
            ui.col({ key: `skeleton-${item}`, w: "full", gap: 8 }, [
              ui.box(SKELETON_LINE, { w: "62%", loop }),
              ui.box(SKELETON_LINE, { w: "40%", loop }),
            ]),
          ),
        );
      }
      if (frame.empty) {
        return ui.col({ w: "full", grow: 1, shrink: true, minH: 0, center: true, gap: 10, role: "status" }, [
          ui.icon(frame.searching ? "magnifying-glass" : "folder", { size: 24, color: "icon-weak" }),
          ui.text(T(frame.empty), { size: 13, color: "text-muted" }),
          frame.empty === "empty"
            ? ui.text(T("emptyDescription"), { size: 12, color: "text-faint", textAlign: "center", wrap: true })
            : null,
          frame.searching
            ? ui.button({
                text: T("clear"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => controller.clearQuery(),
              })
            : null,
        ]);
      }
      return ui.frame(
        {
          key: "ps-list",
          w: "full",
          grow: 1,
          shrink: true,
          minH: 0,
          focusable: true,
          keys: LIST_KEYS,
          label: T("title"),
          onKey: (event) => {
            if (event.keyName) controller.listKey(event.keyName);
          },
        },
        [
          ui.virtualList({
            key: "ps-rows",
            w: "full",
            grow: 1,
            shrink: true,
            minH: 0,
            h: "full",
            count: rows.length,
            estimatedRowHeight: 36,
            gap: 4,
            version: `${frame.structureKey}|${themeKey}`,
            rowVersions: rows.map(rowVersion),
            rowKey: (index) => rows[index]?.key ?? String(index),
            renderRow,
            scrollToIndex: rows.length ? activeIndex : undefined,
            onVisibleRows: (event) => {
              if (event.first !== undefined && event.last !== undefined) {
                controller.onVisibleRows(event.first, event.last);
              }
            },
          }),
        ],
      );
    }

    return ui.col({ w: "full", h: DIALOG_HEIGHT, shrink: true, minH: 0 }, [
      ui.dialogHeader({ title: T("title"), shrink: false }),
      ui.col(BODY, [
        ui.field({
          key: "ps-search",
          w: "full",
          shrink: false,
          editor: controller.editor,
          placeholder: T("search"),
          label: T("search"),
          icon: "magnifying-glass",
          clearable: queryText !== "",
          size: "large",
          keys: FIELD_KEYS,
          onSubmit: () => controller.submit(),
        }),
        // `ui.button` draws no pressed state, so each scope is a selectable tab.
        ui.frame(
          {
            direction: "row",
            w: "full",
            shrink: false,
            gap: 2,
            align: "center",
            focusGroup: true,
            role: "group",
            label: T("title"),
          },
          [
            scopeTab("all", T("all")),
            scopeTab("current", T("currentProject"), !frame.hasCurrentProject),
            frame.hiddenCount ? scopeTab("hidden", T("hidden")) : null,
          ],
        ),
        frame.banner
          ? ui.row({ w: "full", shrink: false, gap: 8, align: "center", role: "status" }, [
              ui.icon("warning", { size: 16, color: "status-warning" }),
              ui.text(T(frame.banner), { grow: 1, shrink: true, minW: 0, size: 13, color: "text-muted", wrap: true }),
              ui.button({
                text: T("retry"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => controller.retry(),
              }),
            ])
          : null,
        frame.topError
          ? ui.text(frame.topError, {
              w: "full",
              shrink: false,
              role: "alert",
              size: 13,
              color: "status-danger",
              wrap: true,
            })
          : null,
        renderList(),
        frame.loading
          ? ui.row({ w: "full", shrink: false, gap: 8, center: true, py: 4, role: "status" }, [
              ui.loader({ size: 14 }),
              ui.text(T(frame.loading), { size: 13, color: "text-muted" }),
            ])
          : null,
      ]),
      ui.divider({ shrink: false }),
      ui.row(
        { w: "full", shrink: false, gap: 12, px: 16, py: 10, align: "center", wrap: true },
        HINTS.map((hint) =>
          ui.row({ key: hint.label, gap: 5, align: "center" }, [
            // `ui.keybind` draws Escape as the macOS ⎋ glyph; these hints spell their keys out.
            ui.row(
              { gap: 3, align: "center" },
              hint.keys.map((cap) => ui.box(KEYCAP, { key: cap }, [ui.text(cap, KEYCAP_TEXT)])),
            ),
            ui.text(T(hint.label), FAINT),
          ]),
        ),
      ),
    ]);
  });
}
