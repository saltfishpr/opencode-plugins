import type { TaskStatus } from "../types";
import { formatTaskStatus } from "./format";

const ui = require("@opencode/ui");

export function statusColors(status: TaskStatus): { text: Color; bg: Color } {
  switch (status) {
    case "running":
      return { text: "accent", bg: "accent-subtle" };
    case "waiting_permission":
      return { text: "status-warning", bg: "status-warning-bg" };
    case "completed":
      return { text: "status-success", bg: "status-success-bg" };
    case "failed":
      return { text: "status-danger", bg: "status-danger-bg" };
    case "cancelled":
      return { text: "text-muted", bg: "surface-2" };
  }
}

export function renderStatusBadge(status: TaskStatus, I18n: I18nService, key?: string): UiNode {
  const colors = statusColors(status);
  return ui.row(
    {
      key,
      px: 6,
      py: 2,
      radius: 4,
      fill: colors.bg,
      align: "center",
      shrink: false,
    },
    [ui.text(formatTaskStatus(status, I18n), { size: 11, weight: "medium", color: colors.text, noWrap: true })],
  );
}
