import type { TaskStatus, TaskSummary, UsageSummary } from "../types";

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
  const days = Math.floor(hours / 24);
  return I18n.RelativeTime(-days, "day");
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
