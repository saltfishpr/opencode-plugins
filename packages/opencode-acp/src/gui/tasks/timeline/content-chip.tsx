import { usePlugin, type IconName } from "@opencode/plugin/gui";
import { createMemo, Show } from "solid-js";

import type { ContentBlockDto } from "../../../rpc.js";
import type { definition } from "../../definition.js";

export function ContentBlockChip(props: { block: Exclude<ContentBlockDto, { type: "text" }> }) {
  const ctx = usePlugin<typeof definition>();

  const chipInfo = createMemo((): { icon: IconName; label: string; detail?: string } => {
    const block = props.block;
    switch (block.type) {
      case "image":
        return {
          icon: "photo",
          label: ctx.t("timeline.attachment.image"),
          detail: block.mimeType,
        };
      case "audio":
        return {
          icon: "outline-audio",
          label: ctx.t("timeline.attachment.audio"),
          detail: block.mimeType,
        };
      case "resource_link":
        return {
          icon: "link",
          label: block.title || block.name,
          detail: block.uri,
        };
      case "resource":
        return {
          icon: "file-document",
          label: ctx.t("timeline.attachment.resource"),
          detail: block.resource.uri,
        };
    }
  });

  return (
    <span class="acp-content-chip" title={chipInfo().detail ?? chipInfo().label}>
      <ctx.ui.Icon name={chipInfo().icon} size="small" />
      <span class="acp-content-chip-label" dir="auto">
        {chipInfo().label}
      </span>
      <Show when={chipInfo().detail}>
        {(detail: () => string) => (
          <span class="acp-content-chip-detail" dir="auto">
            {detail()}
          </span>
        )}
      </Show>
    </span>
  );
}
