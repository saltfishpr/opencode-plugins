import type { Actions } from "./actions";
import { pathKey, sessionActivityTime, type ProjectGroup } from "./model";
import type { Navigator, Row, Scope } from "./navigator";
import type { SessionStatusLabel, SessionStatusReader } from "./session-status";
import type { BranchReader } from "./vcs-branch";

const ui = require("@opencode/ui");

export type NavigatorViewDeps = {
  /** The plugin's id; its own icons are named `<id>:<name>`. */
  readonly pluginId: string;
  readonly nav: Navigator;
  readonly actions: Actions;
  readonly status: SessionStatusReader;
  readonly branches: BranchReader;
  readonly I18n: I18nService;
  readonly Servers: ServersService;
  readonly Theme: ThemeService;
  /** Wall clock the relative times are measured against; it advances once a minute while open. */
  readonly now: number;
  /** Changes whenever the plugin's state does. */
  readonly version: number;
};

type SessionRow = Extract<Row, { kind: "session" }>;
type ProjectRow = Extract<Row, { kind: "project" }>;
type LiveMeta = { readonly status?: SessionStatusLabel; readonly branch?: string; readonly age: string };

const FIELD_KEYS = ["ArrowUp", "ArrowDown", "Escape"];
const LIST_KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Enter"];
const HINTS = [
  { keys: ["↑", "↓"], label: "selectHint" },
  { keys: ["←", "→"], label: "expandHint" },
  { keys: ["Enter"], label: "openHint" },
  { keys: ["Esc"], label: "closeHint" },
];
const SKELETON = [0, 1, 2, 3];
// Rows around the visible ones whose live status, branch and age feed their cache versions.
const META_MARGIN = 10;
const INITIAL_META_ROWS = 30;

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
  busy: boolean,
  disabled: boolean,
  onPress: () => void,
): UiNode {
  // `ui.iconButton` has no busy state of its own.
  if (busy) return ui.box(ACTION_SLOT, { key, role: "status", label }, [ui.loader({ size: 14 })]);
  return ui.iconButton({ key, icon, label, help: label, variant: "ghost-muted", disabled, onPress });
}

export function renderNavigator(view: View, deps: NavigatorViewDeps): UiNode | null {
  const { pluginId, nav, actions, status, branches, I18n, Servers, Theme, now } = deps;
  const T = (key: string, args?: Record<string, unknown>) => I18n.T(key, args);
  // Rows of a virtual list build outside the plugin's render, where a bare name finds only the app's icons.
  const own = (icon: string) => `${pluginId}:${icon}`;
  const rows = nav.rows();
  const activeIndex = nav.activeIndex();
  const scope = nav.scope();
  const busy = actions.busy();
  const locked = actions.locked();
  const themeKey = `${Theme.Current().id}|${view.dark}|${I18n.Locale().id}`;

  const servers = Servers.List();
  const writable = new Map<string, boolean>();
  const serverNames = new Map<string, string>();
  const serverParts: string[] = [];
  for (const server of servers) {
    const canWrite = actions.writable(server.key);
    writable.set(server.key, canWrite);
    serverNames.set(server.key, server.name);
    serverParts.push(`${server.key}:${server.name}:${canWrite ? 1 : 0}`);
  }
  const serverLabel = (group: ProjectGroup): string | undefined =>
    servers.length > 1 || !serverNames.has(group.server) ? (serverNames.get(group.server) ?? group.server) : undefined;

  // Live reads happen here, outside every memo, so a status or branch read that lands later redraws its row.
  const range = nav.visibleRange();
  const metaFirst = range ? Math.max(0, range.first - META_MARGIN) : 0;
  const metaLast = Math.min(range ? range.last + META_MARGIN : INITIAL_META_ROWS, rows.length - 1);
  const meta = new Map<number, LiveMeta>();
  const metaParts: string[] = [];
  for (let index = metaFirst; index <= metaLast; index++) {
    const row = rows[index];
    if (row?.kind !== "session") continue;
    const item = liveMeta(row);
    meta.set(index, item);
    metaParts.push(`${index}:${item.status ?? ""}:${item.branch ?? ""}:${item.age}`);
  }

  function liveMeta(row: SessionRow): LiveMeta {
    const { server, session } = row.entry;
    return {
      status: status.status(server, session),
      branch: branches.branch(server, session.directory),
      age: formatAge(I18n, now, sessionActivityTime(session)),
    };
  }

  function busyFor(key: string) {
    return busy?.key === key ? busy.action : undefined;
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
          serverLabel(row.group) ?? "",
          scope === "hidden",
          busyFor(row.group.key) ?? "",
          locked,
          writable.get(row.group.server) ?? false,
        ].join("|");
      case "session": {
        const session = row.entry.session;
        const item = meta.get(index);
        return [
          active,
          row.current,
          session.title ?? "",
          session.directory,
          sessionActivityTime(session),
          busyFor(row.entry.key) ?? "",
          writable.get(row.entry.server) ?? false,
          item ? `${item.status ?? ""}:${item.branch ?? ""}:${item.age}` : "",
        ].join("|");
      }
      case "more":
        return `${active}|${row.remaining}`;
      case "error":
        return row.message;
    }
  }

  function renderProjectRow(row: ProjectRow, index: number): UiNode {
    const { group } = row;
    const active = index === activeIndex;
    const total = group.entries.length;
    const label = serverLabel(group);
    const canWrite = writable.get(group.server) ?? false;
    const running = busyFor(group.key);
    // The highlighted row and a running action keep their buttons on screen without the pointer.
    const pinned = active || running !== undefined;
    const buttons =
      scope === "hidden"
        ? [
            actionButton("restore", own("project-restore"), T("restore"), false, locked, () =>
              actions.restoreProject(group),
            ),
            actionButton(
              "delete",
              "outline-trash",
              T("deleteProject"),
              running === "deleteProject",
              !canWrite,
              () => void actions.deleteProject(group),
            ),
          ]
        : [
            actionButton("create", own("session-new"), T("create"), false, !canWrite, () => actions.create(group)),
            actionButton("hide", own("project-hide"), T("hideProject"), false, locked, () =>
              actions.hideProject(group),
            ),
          ];
    const node = ui.row(
      PROJECT_ROW,
      { key: row.key, selected: active, role: "button", label: group.name, onPress: () => nav.press(index) },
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
    const active = index === activeIndex;
    const running = busyFor(entry.key);
    const changing = running === "archive" || running === "delete";
    // Opening keeps the meta and its spinner; the highlighted row and a change in progress show the buttons instead.
    const pinned = changing || (active && running !== "open");
    const item = meta.get(index) ?? liveMeta(row);
    const directory = entry.session.directory;
    const description = item.branch
      ? { text: item.branch, help: undefined }
      : pathKey(directory) === pathKey(row.group.directory)
        ? undefined
        : { text: directory, help: directory };
    const title = entry.session.title || T("untitled");
    const canWrite = writable.get(entry.server) ?? false;
    return ui.row(
      SESSION_ROW,
      {
        key: row.key,
        selected: active,
        fill: row.current && !active ? "surface-hover" : undefined,
        role: "button",
        label: title,
        onPress: () => nav.press(index),
      },
      [
        row.current ? ui.box(CURRENT_BAR) : null,
        ui.col(COPY, [
          ui.text(title, TITLE, { dir: "auto" }),
          description ? ui.text(description.text, DESCRIPTION, { help: description.help, dir: "auto" }) : null,
        ]),
        ui.row({ gap: 8, align: "center", shrink: false }, [
          running === "open" ? ui.loader({ size: 14 }) : null,
          item.status
            ? ui.row({ gap: 5, align: "center" }, [
                ui.box(STATUS_DOT, { fill: item.status === "working" ? "accent" : "status-warning" }),
                ui.text(T(item.status), FAINT, { color: "text-muted" }),
              ])
            : null,
          ui.box(RIGHT_SLOT, [
            pinned
              ? null
              : ui.row({ w: "full", h: "full", align: "center", justify: "end" }, [
                  ui.text(item.age, META_TEXT, { textAlign: "end" }),
                ]),
            ui.row(ACTIONS, { revealOnHover: !pinned }, [
              actionButton("archive", own("session-archive"), T("archive"), running === "archive", !canWrite, () => {
                void actions.archive(entry);
              }),
              actionButton("delete", "outline-trash", T("delete"), running === "delete", !canWrite, () => {
                void actions.remove(entry);
              }),
            ]),
          ]),
        ]),
      ],
    );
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
            onPress: () => nav.press(index),
          },
          [ui.text(text, DESCRIPTION)],
        );
      }
      case "error":
        return ui.text(row.message, {
          key: row.key,
          role: "alert",
          size: 13,
          color: "status-danger",
          pl: 56,
          pr: 8,
          py: 4,
          wrap: true,
        });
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
        onPress: disabled ? undefined : () => nav.setScope(id),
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
    if (nav.showSkeleton()) {
      const loop = view.reducedMotion ? undefined : "blink:1.6:0.4";
      return ui.col(
        { w: "full", grow: 1, shrink: true, minH: 0, clip: true, gap: 16, pad: 8, role: "status", label: T("loading") },
        SKELETON.map((item) =>
          ui.col({ key: `skeleton-${item}`, w: "full", gap: 8 }, [
            ui.box(SKELETON_LINE, { w: "62%", loop }),
            ui.box(SKELETON_LINE, { w: "40%", loop }),
          ]),
        ),
      );
    }
    const empty = nav.empty();
    if (empty) {
      const searching = nav.searching();
      return ui.col({ w: "full", grow: 1, shrink: true, minH: 0, center: true, gap: 10, role: "status" }, [
        ui.icon(searching ? "magnifying-glass" : "folder", { size: 24, color: "icon-weak" }),
        ui.text(T(empty), { size: 13, color: "text-muted" }),
        empty === "empty"
          ? ui.text(T("emptyDescription"), { size: 12, color: "text-faint", textAlign: "center", wrap: true })
          : null,
        searching
          ? ui.button({ text: T("clear"), variant: "ghost-muted", size: "small", onPress: () => nav.clearQuery() })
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
          if (event.keyName) nav.listKey(event.keyName);
        },
        // Rows keep their order while the pointer is over the list.
        onHover: (event) => {
          if (event.entered) nav.freezeOrder();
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
          version: `${nav.structureVersion()}|${themeKey}`,
          rowVersions: rows.map(rowVersion),
          rowKey: (index) => rows[index]?.key ?? String(index),
          renderRow,
          scrollToIndex: rows.length ? activeIndex : undefined,
          // A wheel or trackpad scroll counts as browsing, as a key press does.
          onScroll: () => nav.scrolled(),
          onVisibleRows: (event) => {
            if (event.first !== undefined && event.last !== undefined) nav.visibleRowsChanged(event.first, event.last);
          },
        }),
      ],
    );
  }

  const banner = nav.banner();
  const topError = nav.topError();
  const loading = nav.loading();
  const memoKey = [
    deps.version,
    nav.editor.Version(),
    nav.structureVersion(),
    scope,
    activeIndex,
    nav.hasCurrentProject() ? 1 : 0,
    nav.hiddenCount(),
    view.reducedMotion ? 1 : 0,
    themeKey,
    now,
    ...serverParts,
    ...metaParts,
  ].join("|");

  return view.Memo("ps-navigator", memoKey, () =>
    ui.col({ w: "full", h: DIALOG_HEIGHT, shrink: true, minH: 0 }, [
      ui.dialogHeader({ title: T("title"), shrink: false }),
      ui.col(BODY, [
        ui.field({
          key: "ps-search",
          w: "full",
          shrink: false,
          editor: nav.editor,
          placeholder: T("search"),
          label: T("search"),
          icon: "magnifying-glass",
          clearable: nav.editor.Text() !== "",
          size: "large",
          keys: FIELD_KEYS,
          onSubmit: () => nav.submit(),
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
            scopeTab("current", T("currentProject"), !nav.hasCurrentProject()),
            nav.hiddenCount() ? scopeTab("hidden", T("hidden")) : null,
          ],
        ),
        banner
          ? ui.row({ w: "full", shrink: false, gap: 8, align: "center", role: "status" }, [
              ui.icon("warning", { size: 16, color: "status-warning" }),
              ui.text(T(banner), { grow: 1, shrink: true, minW: 0, size: 13, color: "text-muted", wrap: true }),
              ui.button({ text: T("retry"), variant: "ghost-muted", size: "small", onPress: () => nav.retry() }),
            ])
          : null,
        topError
          ? ui.text(topError, { w: "full", shrink: false, role: "alert", size: 13, color: "status-danger", wrap: true })
          : null,
        renderList(),
        loading
          ? ui.row({ w: "full", shrink: false, gap: 8, center: true, py: 4, role: "status" }, [
              ui.loader({ size: 14 }),
              ui.text(T(loading), { size: 13, color: "text-muted" }),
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
    ]),
  );
}
