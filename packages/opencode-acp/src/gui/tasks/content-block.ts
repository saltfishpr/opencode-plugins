import { makeAudioBlockKey } from "../resources/audio";
import { makeImageBlockKey } from "../resources/image";
import type { ContentBlockDto } from "../types";
import type { TimelineRenderContext } from "./timeline-context";

const ui = require("@opencode/ui");

export const CONTENT_CHIP_STYLE = Object.freeze({
  px: 8,
  py: 4,
  radius: 6,
  gap: 6,
  align: "center" as const,
  fill: "surface-2" as const,
  border: "border-weak" as const,
  borderWidth: 1,
});

const IMAGE_MAX_HEIGHT = 260;
const IMAGE_PLACEHOLDER_HEIGHT = 120;
const IMAGE_REFERENCE_WIDTH = 360;
const CODE_MAX_LINES = 13;

function fileBasename(value: string | undefined): string {
  if (value === undefined) return "";
  const stripped = value.split(/[?#]/, 1)[0] ?? "";
  let path = stripped;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(path);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!.toLowerCase();
    // Preserve Windows drive letters (e.g. C:\foo.ts) and file:// URIs; ignore non-file URI schemes.
    if (scheme === "file") {
      path = path.slice(schemeMatch[0].length);
    } else if (scheme.length > 1) {
      return "";
    }
  }
  const normalized = path.replace(/\\/g, "/");
  if (normalized.endsWith("/")) return "";
  const index = normalized.lastIndexOf("/");
  const base = (index >= 0 ? normalized.slice(index + 1) : normalized).trim();
  if (base === "" || base === "." || base === ".." || base.includes(":")) return "";
  return base;
}

export function fileIcon(nameOrPath: string | undefined): IconName {
  const base = fileBasename(nameOrPath);
  return base.length > 0 ? `file:${base}` : "file-document";
}

function computeImageHeight(imgState: ImageState): number {
  if (
    imgState.status === "loaded" &&
    imgState.width != null &&
    imgState.height != null &&
    imgState.width > 0 &&
    imgState.height > 0
  ) {
    const scale = Math.min(1, IMAGE_REFERENCE_WIDTH / imgState.width, IMAGE_MAX_HEIGHT / imgState.height);
    return Math.min(IMAGE_MAX_HEIGHT, Math.max(48, Math.round(imgState.height * scale)));
  }
  return IMAGE_PLACEHOLDER_HEIGHT;
}

export function renderContentBlock(
  ctx: TimelineRenderContext,
  blockKey: string,
  block: ContentBlockDto,
  rich: boolean,
): UiNode {
  const { I18n, Images, Links, view, state, taskScope, target } = ctx;

  switch (block.type) {
    case "text":
      return ui.code({
        key: `${blockKey}-code`,
        content: block.text,
        wrap: true,
        maxLines: CODE_MAX_LINES,
        w: "full",
      });

    case "image": {
      const chip = ui.row(CONTENT_CHIP_STYLE, { key: `${blockKey}-chip`, help: block.mimeType }, [
        ui.icon("photo", { size: 13, color: "icon-weak" }),
        ui.text(I18n.T("timeline.attachment.image"), { size: 12, color: "text-base" }),
        ui.text(block.mimeType, { size: 11, color: "text-muted", truncate: true }),
      ]);
      if (rich && block.data.length > 0) {
        const imageId = state.images.getOrLoadImage(taskScope, makeImageBlockKey(taskScope, blockKey), block);
        if (imageId === null) return chip;
        const imgState = Images.State(imageId);
        const h = computeImageHeight(imgState);
        return ui.col({ key: `${blockKey}-img-wrap`, w: "full", gap: 4 }, [
          ui.image(
            {
              key: `${blockKey}-img`,
              image: imageId,
              w: "full",
              h,
              maxH: IMAGE_MAX_HEIGHT,
              fit: "contain",
              radius: 6,
              placeholder: "surface-2",
              preview: true,
              label: I18n.T("timeline.attachment.image"),
            },
            chip,
          ),
        ]);
      }
      return chip;
    }

    case "audio": {
      const audioKey = makeAudioBlockKey(taskScope, blockKey);
      const isPlaying = state.audio.playingAudioKey() === audioKey;
      return ui.row(CONTENT_CHIP_STYLE, { key: `${blockKey}-audio`, justify: "between" }, [
        ui.row({ gap: 6, align: "center", minW: 0, shrink: true }, [
          ui.icon("outline-audio", { size: 13, color: "icon-weak" }),
          ui.text(I18n.T("timeline.attachment.audio"), { size: 12, color: "text-base" }),
          ui.text(block.mimeType, { size: 11, color: "text-muted", truncate: true }),
        ]),
        block.data.length > 0
          ? ui.button({
              key: `${blockKey}-audio-btn`,
              text: I18n.T(isPlaying ? "timeline.audio.stop" : "timeline.audio.play"),
              variant: isPlaying ? "danger" : "neutral",
              size: "small",
              onPress: view.Handler(() => {
                state.audio.toggleAudio(taskScope, audioKey, block.data, block.mimeType);
              }),
            })
          : null,
      ]);
    }

    case "resource_link": {
      const label = block.title || block.name;
      return ui.row(
        CONTENT_CHIP_STYLE,
        {
          key: `${blockKey}-reslink`,
          role: "button",
          label: label || block.uri,
          help: block.uri,
          cursor: "pointer",
          hover: "surface-hover",
          onPress: view.Handler(() => {
            Links.Open({ href: block.uri, sessionId: target.sessionId });
          }),
        },
        [
          ui.icon("link", { size: 13, color: "icon-weak" }),
          ui.text(label, { size: 12, color: "text-base", truncate: true, dir: "auto" }),
          ui.text(block.uri, { size: 11, color: "text-muted", truncate: true, dir: "auto" }),
        ],
      );
    }

    case "resource": {
      const chip = ui.row(CONTENT_CHIP_STYLE, { key: `${blockKey}-res-chip`, help: block.resource.uri }, [
        ui.icon(fileIcon(block.resource.uri), { size: 13, color: "icon-weak" }),
        ui.text(I18n.T("timeline.attachment.resource"), { size: 12, color: "text-base" }),
        ui.text(block.resource.uri, { size: 11, color: "text-muted", truncate: true, dir: "auto" }),
      ]);
      if (rich && "text" in block.resource && block.resource.text.length > 0) {
        const extension = /\.([\w+-]+)$/.exec(fileBasename(block.resource.uri))?.[1];
        const mimeLanguage = block.resource.mimeType?.split(/[/;]/)[1]?.replace(/^x-/, "");
        return ui.col({ key: `${blockKey}-res-wrap`, w: "full", gap: 6 }, [
          chip,
          ui.code({
            key: `${blockKey}-res-code`,
            content: block.resource.text,
            language: extension ?? mimeLanguage,
            wrap: true,
            maxLines: CODE_MAX_LINES,
            w: "full",
          }),
        ]);
      }
      return chip;
    }
  }
}
