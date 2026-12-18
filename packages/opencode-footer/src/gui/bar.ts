import { serverIndicatorProps } from "@saltfishpr/opencode-shared-gui";

import { getOrderedIds, type BuiltinId, type DisplayState, type FooterSide } from "./state";

const ui = require("@opencode/ui");

const WINDOWS_DRIVE_RE = /^[A-Za-z]:$/;

/**
 * Folds a leading home directory (`/Users/<you>`, `/home/<you>`, `/root`, or `<D>:\Users\<you>`)
 * to `~`, matching OpenCode Desktop's `infer_home` (`opencode-kit/src/path.rs`).
 */
function abbreviateWorkspacePath(path: string): string {
  const parts = path.split(/[\\/]/);
  const p0 = parts[0];
  const p1 = parts[1];
  const p2 = parts[2];
  const sep = path.includes("\\") ? "\\" : "/";

  let home = "";
  if (p0 === "" && p1 === "root") {
    home = `${sep}root`;
  } else if (p0 === "" && (p1 === "Users" || p1 === "home") && p2 !== undefined && p2 !== "") {
    home = `${sep}${p1}${sep}${p2}`;
  } else if (p0 !== undefined && WINDOWS_DRIVE_RE.test(p0) && p1 === "Users" && p2 !== undefined && p2 !== "") {
    home = `${p0}${sep}Users${sep}${p2}`;
  }

  if (!home) return path;
  if (path === home) return "~";
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

export interface FooterBarContext {
  readonly preview: boolean;
  readonly state: DisplayState;
  readonly server?: ServerInfo;
  readonly serverKey?: string;
  readonly health?: ServerHealth | null;
  readonly directory?: string;
  readonly branch?: string;
  readonly width?: number;
  readonly onOpenServers?: () => void;
  readonly onCopyPath?: (directory: string, displayPath: string) => void;
  readonly onCopyBranch?: (branch: string) => void;
  readonly t: (key: string) => string;
}

const SIDE_LEFT_STYLE = Object.freeze({
  align: "center" as const,
  gap: 8,
  grow: 1,
  shrink: true,
  minW: 0,
  clip: true,
});

const SIDE_RIGHT_STYLE = Object.freeze({
  align: "center" as const,
  gap: 8,
  shrink: true,
  minW: 0,
  clip: true,
});

const ITEM_BUTTON_STYLE = Object.freeze({
  align: "center" as const,
  gap: 6,
  px: 4,
  py: 1,
  radius: 4,
  hover: "surface-hover" as const,
  press: "surface-press" as const,
  cursor: "pointer" as const,
  shrink: true,
  minW: 0,
});

const STATIC_ITEM_STYLE = Object.freeze({
  align: "center" as const,
  gap: 6,
  shrink: true,
  minW: 0,
});

function renderBuiltinItem(id: BuiltinId, input: FooterBarContext, view: View): UiNode | null {
  const { state, preview, t } = input;

  if (id === "server") {
    const serverName = preview ? "Local" : input.server?.name || input.serverKey || "opencode";
    const indicatorProps: UiServerIndicatorProps = preview
      ? { health: { healthy: true } }
      : serverIndicatorProps(input.server, input.health);
    const content = [
      ui.serverIndicator({ ...indicatorProps, key: `footer-server-indicator-${preview ? "preview" : "live"}` }),
      ui.text(serverName, {
        size: state.fontSize,
        lineHeight: 16,
        color: "text-muted",
        truncate: true,
        shrink: true,
        noWrap: true,
        dir: "auto",
      }),
    ];

    if (preview || !input.onOpenServers) {
      return ui.row(STATIC_ITEM_STYLE, { key: "footer-item-server-preview" }, content);
    }

    const openServers = input.onOpenServers;
    return ui.row(
      ITEM_BUTTON_STYLE,
      {
        key: "footer-item-server",
        role: "button",
        label: serverName,
        help: t("footer.server.openSettings"),
        helpSide: "top",
        onPress: view.Handler(() => {
          openServers();
        }),
      },
      content,
    );
  }

  if (id === "path") {
    const rawDirectory = preview ? "~/repos/my-app" : input.directory;
    if (!rawDirectory) return null;
    const displayPath = preview ? rawDirectory : abbreviateWorkspacePath(rawDirectory);
    const maxW = input.width !== undefined && input.width > 0 ? Math.max(120, Math.floor(input.width * 0.36)) : 320;
    const textNode = ui.text(displayPath, {
      size: state.fontSize,
      lineHeight: 16,
      color: "text-faint",
      truncate: true,
      shrink: true,
      noWrap: true,
      dir: "ltr",
      maxW,
    });

    if (preview || !input.onCopyPath) {
      return ui.row(STATIC_ITEM_STYLE, { key: "footer-item-path-preview" }, [textNode]);
    }

    const copyPath = input.onCopyPath;
    return ui.row(
      ITEM_BUTTON_STYLE,
      {
        key: "footer-item-path",
        role: "button",
        label: displayPath,
        help: `${rawDirectory}\n${t("footer.path.copy")}`,
        helpSide: "top",
        onPress: view.Handler(() => {
          copyPath(rawDirectory, displayPath);
        }),
      },
      [textNode],
    );
  }

  const branchName = preview ? "main" : input.branch;
  if (!branchName) return null;
  const branchContent = [
    ui.icon("branch", { size: 12, color: "icon-weak" }),
    ui.text(branchName, {
      size: state.fontSize,
      lineHeight: 16,
      color: "text-weak",
      truncate: true,
      shrink: true,
      noWrap: true,
      dir: "ltr",
    }),
  ];

  if (preview || !input.onCopyBranch) {
    return ui.row(STATIC_ITEM_STYLE, { key: "footer-item-branch-preview", gap: 4 }, branchContent);
  }

  const copyBranch = input.onCopyBranch;
  return ui.row(
    ITEM_BUTTON_STYLE,
    {
      key: "footer-item-branch",
      gap: 4,
      role: "button",
      label: branchName,
      help: t("footer.branch.copy"),
      helpSide: "top",
      onPress: view.Handler(() => {
        copyBranch(branchName);
      }),
    },
    branchContent,
  );
}

function renderSide(side: FooterSide, input: FooterBarContext, view: View): UiNode | null {
  const { state, preview } = input;
  const visibleNodes: UiNode[] = [];

  for (const id of getOrderedIds(state, side)) {
    if (!state.items[id].enabled) continue;
    const node = renderBuiltinItem(id, input, view);
    if (!node) continue;
    if (visibleNodes.length > 0) {
      visibleNodes.push(
        ui.text("·", {
          key: `footer-sep-${side}-${id}`,
          size: state.fontSize,
          lineHeight: 16,
          color: "text-faint",
          opacity: 0.6,
          noWrap: true,
        }),
      );
    }
    visibleNodes.push(node);
  }

  if (visibleNodes.length === 0) return null;
  const style = side === "left" ? SIDE_LEFT_STYLE : SIDE_RIGHT_STYLE;
  return ui.row(style, { key: `footer-side-${side}-${preview ? "preview" : "live"}` }, visibleNodes);
}

export function renderFooterBar(input: FooterBarContext, view: View): UiNode | null {
  if (!input.state.enabled) return null;

  const left = renderSide("left", input, view);
  const right = renderSide("right", input, view);
  if (!left && !right) return null;

  const children: UiNode[] = [];
  if (left) {
    children.push(left);
  } else {
    children.push(ui.spacer({ grow: 1 }));
  }
  if (right) {
    children.push(right);
  }

  return ui.row(
    {
      key: input.preview ? "opencode-footer-preview-bar" : "opencode-footer-bar",
      w: "full",
      h: input.state.height,
      minH: input.state.height,
      align: "center",
      justify: "between",
      gap: 12,
      px: input.preview ? 0 : 12,
      pb: input.preview ? 0 : 4,
      minW: 0,
    },
    children,
  );
}
