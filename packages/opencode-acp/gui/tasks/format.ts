import type { TaskStatus, TaskSummary, UsageSummary } from "../../src/rpc";
import type { AcpState, SessionTarget } from "../store/acp-state";

const ui = require("@opencode/ui");

export interface TimelineRenderServices {
  readonly I18n: I18nService;
  readonly Images: ImagesService;
  readonly Links: LinksService;
  readonly isCopied: (key: string) => boolean;
  readonly copyText: (seq: number, key: string, text: string) => void;
}

export interface TimelineRenderContext extends TimelineRenderServices {
  readonly view: View;
  readonly state: AcpState;
  readonly target: SessionTarget;
}

export const META_TEXT = Object.freeze({ size: 11, color: "text-muted" as const, truncate: true });
export const META_MONO = Object.freeze({ size: 11, mono: true, color: "text-muted" as const, truncate: true });
export const ERROR_CARD_STYLE = Object.freeze({
  w: "full" as const,
  pad: 10,
  radius: 8,
  gap: 4,
  fill: "status-danger-bg" as const,
  border: "status-danger" as const,
  borderWidth: 1,
});

const BADGE_STYLE = Object.freeze({
  px: 6,
  py: 2,
  radius: 4,
  align: "center" as const,
  shrink: false,
});

function statusColors(status: TaskStatus): { text: Color; bg: Color } {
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
  return ui.row(BADGE_STYLE, { key, fill: colors.bg }, [
    ui.text(formatTaskStatus(status, I18n), { size: 11, weight: "medium", color: colors.text, noWrap: true }),
  ]);
}

export function formatTaskTitle(task: Pick<TaskSummary, "title">, I18n: I18nService): string {
  const trimmed = task.title.trim();
  return trimmed.length > 0 ? trimmed : I18n.T("tasks.untitled");
}

export function formatTaskStatus(status: TaskStatus, I18n: I18nService): string {
  return I18n.T(`tasks.status.${status}`);
}

export function formatRelativeTime(timestamp: number, now: number, I18n: I18nService): string {
  const diffMs = Math.max(0, now - timestamp);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return I18n.T("tasks.time.justNow");
  if (minutes < 60) return I18n.RelativeTime(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return I18n.RelativeTime(-hours, "hour");
  return I18n.RelativeTime(-Math.floor(hours / 24), "day");
}

function compactNumber(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}

export function formatTokenCount(value: number): string {
  if (value >= 999_500) return `${compactNumber(value / 1_000_000)}M`;
  if (value >= 1_000) return `${compactNumber(value / 1_000)}k`;
  return String(value);
}

export function formatTaskUsage(usage: UsageSummary): string {
  const used = formatTokenCount(usage.used);
  return usage.size > 0 ? `${used} / ${formatTokenCount(usage.size)}` : used;
}

export function formatUsageTooltip(usage: UsageSummary, I18n: I18nService): string {
  const used = I18n.Number(usage.used);
  const parts = [
    usage.size > 0
      ? I18n.T("tasks.usage.tooltip", { used, size: I18n.Number(usage.size) })
      : I18n.T("tasks.usage.tooltipNoSize", { used }),
  ];
  if (usage.cost !== null) {
    const absAmount = Math.abs(usage.cost.amount);
    const maxFraction = absAmount > 0 && absAmount < 0.01 ? 4 : 2;
    const currency = usage.cost.currency.trim().toUpperCase() || undefined;
    const amount = I18n.Number(usage.cost.amount, { style: "currency", currency, maxFraction });
    parts.push(I18n.T("tasks.usage.cost", { amount }));
  }
  return parts.join(" · ");
}

export function formatTaskElapsed(startedAt: number, now: number, I18n: I18nService): string {
  const total = Math.max(0, Math.floor((now - startedAt) / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  if (total < 60) return I18n.T("tasks.duration.seconds", { count: total });
  if (total < 3600) {
    return I18n.T("tasks.duration.minutesSeconds", {
      minutes: Math.floor(total / 60),
      seconds: pad(total % 60),
    });
  }
  return I18n.T("tasks.duration.hoursMinutes", {
    hours: Math.floor(total / 3600),
    minutes: pad(Math.floor(total / 60) % 60),
  });
}
