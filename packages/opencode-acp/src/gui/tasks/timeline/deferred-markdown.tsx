import { usePlugin } from "@opencode/plugin/gui";
import { createEffect, createSignal, For, onCleanup, untrack } from "solid-js";

import type { definition } from "../../definition.js";

interface MarkdownContainer {
  querySelector(selector: string): { hasAttribute(name: string): boolean } | null;
}

declare const MutationObserver: new (callback: () => void) => {
  observe(target: object, options: { attributes: boolean; attributeFilter: string[] }): void;
  disconnect(): void;
};

// A host without the readiness marker must still show the latest reply.
const READY_TIMEOUT_MS = 5_000;

export function DeferredMarkdown(props: { text: string }) {
  const ctx = usePlugin<typeof definition>();
  const [versions, setVersions] = createSignal<[string] | [string, string] | undefined>([props.text]);
  let container: MarkdownContainer;

  createEffect(() => {
    const current = versions();
    if (!current) return;
    const [visible, pending] = current;
    if (pending === undefined) {
      if (props.text !== visible) setVersions([visible, props.text]);
      return;
    }

    const markdown = container.querySelector(':scope > [inert] [data-component="markdown"]');
    if (!markdown || typeof MutationObserver === "undefined") {
      setVersions(undefined);
      return;
    }

    const showWhenReady = () => {
      if (!markdown.hasAttribute("data-markdown-ready")) return;
      // A history replacement may supersede this render; ordinary appended deltas can follow it.
      const latest = untrack(() => props.text);
      setVersions([latest.startsWith(pending) ? pending : visible]);
    };

    const observer = new MutationObserver(showWhenReady);
    observer.observe(markdown, { attributes: true, attributeFilter: ["data-markdown-ready"] });
    const timeout = setTimeout(() => setVersions(undefined), READY_TIMEOUT_MS);
    onCleanup(() => {
      observer.disconnect();
      clearTimeout(timeout);
    });
    showWhenReady();
  });

  return (
    <div ref={(el: unknown) => (container = el as MarkdownContainer)} class="acp-deferred-markdown">
      <For each={versions()} fallback={<ctx.ui.Markdown text={props.text} class="acp-tl-markdown" />}>
        {(text, index) => (
          <div inert={index() === 1}>
            <ctx.ui.Markdown text={text} class="acp-tl-markdown" />
          </div>
        )}
      </For>
    </div>
  );
}
