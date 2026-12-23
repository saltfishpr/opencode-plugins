import ui from "@opencode/ui";

import type { Caption, IconRef, InlineRun, TagSize, Tone } from "../shared/inline";
import { isWebUrl } from "../shared/url";

export const toneColor = {
  neutral: "text-weak",
  info: "status-info",
  success: "status-success",
  warning: "status-warning",
  error: "status-danger",
} as const;

export function surface(variant?: "plain" | "clear" | "card" | "sunk"): UiBoxProps {
  if (variant !== "card" && variant !== "sunk") return {};
  return { fill: variant === "sunk" ? "bg-weak" : "surface-1", border: "border-weak", radius: 8, pad: 10 };
}

export function image(src: string | undefined, alt: string, size?: number, key?: string): UiNode {
  if (!isWebUrl(src)) return ui.text(alt, key ? { key } : {});
  return ui.image(
    { key, src, label: alt, role: "img", w: size ?? "full", h: size ?? 152, fit: "contain", radius: 4 },
    ui.text(alt),
  );
}

// Desktop 2.6.6 BuiltinIconName. Never resolve an input string as a file or another plugin's icon.
const builtins = new Set(
  `align-right appearance archive arrow-down-to-line arrow-left arrow-right arrow-undo-down arrow-up
arrow-up-right brain branch branch-out bubble-5 bullet-list check check-small checklist chevron-double-right
chevron-down chevron-grabber-vertical chevron-left chevron-right circle-ban-sign circle-ban-sign-bold
circle-check circle-check-bold circle-exclamation circle-x circle-xmark clock close close-small cloud-upload
code code-lines code-slash collapse comment console copy cube dash dash-bold discord dot-grid download edit
edit-small-2 enter expand extensions eye file-document file-tree file-tree-active filetree fill-triangle-down
flask folder folder-add-left fork github glasses globe graduation-cap grid-plus help help-bold info keyboard
layout-bottom layout-bottom-full layout-bottom-partial layout-left layout-left-full layout-left-partial
layout-right layout-right-full layout-right-partial link lock magnifying-glass magnifying-glass-menu mcp menu
minus models monitor new-session new-session-active notifications open-file outline-arrow-left
outline-arrow-right outline-arrow-to-corner-top-right outline-arrow-up-right outline-audio outline-brain
outline-browser-annotate outline-chevron-down outline-chevron-right outline-code-brackets outline-console
outline-cookie outline-copy outline-dots outline-expand outline-eye outline-eye-slash outline-globe
outline-globe-plus outline-hexagonal-warning outline-list-changelog outline-magnifier-minus
outline-magnifier-plus outline-maximize outline-pair outline-photo outline-quote outline-reset
outline-rotate-clockwise outline-share outline-sliders outline-square-arrow outline-steer outline-text
outline-trash outline-undo outline-video outline-wave-audio outline-worktree outline-xmark pencil-line photo
plus plus-small post-skill prompt providers refresh reset review review-active review-arrow-left
review-arrow-right review-collapse-lines review-expand-lines review-split review-unified select-chevron
select-element selector server settings-gear share shield sidebar sidebar-active sliders speech-bubble split
square-arrow-top-right status status-active stop task terminal terminal-active text-wrap trash unified
warning warning-bold waveform window-analytics window-cursor workspace workspace-isolated workspace-new
xmark-small`.split(/\s+/),
);
const categories = new Map<string, BuiltinIconName>([
  ["people", "outline-pair"],
  ["charts", "window-analytics"],
  ["finance", "window-analytics"],
  ["buildings", "workspace"],
  ["travel", "globe"],
  ["nature", "globe"],
  ["tools", "settings-gear"],
  ["shapes", "cube"],
  ["communication", "speech-bubble"],
  ["multimedia", "outline-video"],
  ["home", "workspace"],
]);

export function hostIcon(name: string, category?: string): IconName {
  return builtins.has(name) ? name : (categories.get(category ?? "") ?? "info");
}

export function iconButton(props: UiIconButtonProps, shape?: "circle" | "square"): UiNode {
  if (shape !== "circle") return ui.iconButton(props);
  const side = props.size === "small" ? 24 : props.size === "large" ? 36 : 30;
  return ui.box({ w: side, h: side, radius: side / 2, clip: side / 2 }, [
    ui.iconButton({ ...props, w: side, h: side }),
  ]);
}

const toneFill = {
  neutral: "bg-weak",
  info: "status-info-bg",
  success: "status-success-bg",
  warning: "status-warning-bg",
  error: "status-danger-bg",
} as const;
const fontSize = { xs: 11, sm: 12, md: 14, lg: 16 } as const;
const iconSize = { xs: 12, sm: 15, md: 18, lg: 24, xl: 32 } as const;
const iconStyle = {
  neutral: [toneFill.neutral, toneColor.neutral],
  info: [toneFill.info, toneColor.info],
  success: [toneFill.success, toneColor.success],
  warning: [toneFill.warning, toneColor.warning],
  danger: [toneFill.error, toneColor.error],
  inverted: ["surface-inverse", "bg-base"],
  filled: ["accent", "icon-on-accent"],
  soft: ["accent-subtle", "text-interactive"],
} as const;

export function tag(label: string, tone: Tone = "neutral", key?: string, size?: TagSize, icon?: IconRef): UiNode {
  const glyph = icon && hostIcon(icon.name, icon.category);
  if (size === "lg")
    return ui.row({ key, align: "center", gap: 4, fill: toneFill[tone], px: 9, py: 4, radius: 8 }, [
      glyph && ui.icon(glyph, { size: 16, label: icon?.name, color: toneColor[tone] }),
      ui.text(label, { size: 16, weight: "medium", color: toneColor[tone] }),
    ]);
  return ui.badge({
    key,
    text: label,
    icon: glyph,
    standard: size === "md",
    variant: tone === "error" ? "danger" : tone === "info" ? "accent" : tone,
  });
}

function captioned(media: UiNode, caption?: Caption): UiNode {
  if (!caption) return media;
  const labels = ui.col({ gap: 2, shrink: true, minW: 0 }, [
    ui.text(caption.title, { weight: caption.bold ? "semibold" : "regular", selectable: true }),
    caption.subtitle !== undefined && ui.text(caption.subtitle, { size: 12, color: "text-weak", selectable: true }),
  ]);
  return caption.layout === "vertical"
    ? ui.col({ gap: 4 }, [media, labels])
    : ui.row({ gap: 6, align: "center" }, [media, labels]);
}

export function inline(
  runs: InlineRun[],
  tone?: "default" | "muted" | "strong",
  keyPrefix = "inline",
  defaultSize?: number,
): UiNode {
  const children = runs.map((run, i): UiNode => {
    const key = `${keyPrefix}/${i}`;
    switch (run.kind) {
      case "text":
        return ui.rich(
          [
            {
              text: run.text,
              bold: run.bold || tone === "strong",
              strike: run.strike,
              color: run.muted || tone === "muted" ? "text-weak" : "text-base",
            },
          ],
          {
            key,
            selectable: true,
            shrink: true,
            size: run.size ? fontSize[run.size] : defaultSize,
            tabular: run.tabular,
          },
        );
      case "metric": {
        const change = (run.variant ?? "change") === "change";
        const sign = change ? run.value.trim()[0] : undefined;
        const segments: UiRichSegment[] = [
          {
            text: run.value,
            bold: run.variant === "headline",
            color: sign === "+" ? "status-success" : sign === "-" || sign === "−" ? "status-danger" : "text-base",
          },
        ];
        if (run.previousValue !== undefined)
          segments.push({ text: ` ${run.previousValue}`, strike: true, color: "text-weak" });
        if (run.trend) {
          const up = run.trend.direction === "up";
          segments.push({
            text: ` ${up ? "↑" : "↓"} ${Math.abs(run.trend.value)}%`,
            color: up ? "status-success" : "status-danger",
          });
        }
        if (run.label && run.previousValue === undefined)
          segments.push({ text: ` ${run.label}`, color: "text-weak", size: 12 });
        const value = ui.rich(segments, {
          key,
          size: run.size ? fontSize[run.size] : (defaultSize ?? (change ? 12 : 14)),
          selectable: true,
          tabular: true,
        });
        return run.label && run.previousValue !== undefined
          ? ui.col({ gap: 2 }, [value, ui.text(run.label, { color: "text-weak", size: 12, selectable: true })])
          : value;
      }
      case "icon": {
        const size = run.size ? iconSize[run.size] : 15;
        const [fill, color] = iconStyle[run.variant ?? "neutral"];
        const glyph = ui.icon(hostIcon(run.name, run.category), { key, size, color, label: run.label || run.name });
        return captioned(run.variant ? ui.box({ pad: 4, radius: 6, fill }, [glyph]) : glyph, run.caption);
      }
      case "inlineImage":
        return captioned(
          image(run.src, run.alt, run.size === "large" ? undefined : (run.size ?? 22), key),
          run.caption,
        );
      case "tag":
        return tag(run.label, run.tone, key, run.size, run.icon);
    }
  });
  return children.length === 1 ? children[0]! : ui.row({ gap: 4, wrap: true, align: "center" }, children);
}
