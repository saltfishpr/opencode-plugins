import ui from "@opencode/ui";

import type { CardDocument, OpenUIInputs } from "../shared/display";
import { clearCopyTimer, renderCardView, type CardViewState } from "./card-views";

export interface CardRenderModel {
  key: string;
  source: string;
  document?: CardDocument;
  phase: "idle" | "pending" | "ready" | "failed";
  notice?: string;
  diagnostic?: string;
  pendingInputs?: OpenUIInputs;
  interactive: boolean;
  panel: boolean;
}

export interface CardRenderCallbacks {
  onEdit?(binding: string, value: string | [number]): void;
  onOpenPanel?(): void;
  onRestore?(): void;
}

export interface CardRenderer {
  render(view: View, model: CardRenderModel, callbacks: CardRenderCallbacks): UiNode;
  reset(key?: string): void;
  dispose(): void;
}

interface CardState extends CardViewState {
  source: string;
}

export function createCardRenderer(ctx: WindowContext, changed: () => void): CardRenderer {
  const i18n = ctx.GetService("I18n");
  const system = ctx.GetService("System");
  const cards = new Map<string, CardState>();
  let disposed = false;

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const state of cards.values()) clearCopyTimer(state);
    cards.clear();
    disposal.Disconnect();
  }
  const disposal = ctx.Disposing.Connect(dispose);

  function render(view: View, model: CardRenderModel, callbacks: CardRenderCallbacks): UiNode {
    if (disposed) return ui.col({});
    let found = cards.get(model.key);
    if (!found || found.source !== model.source) {
      if (found) clearCopyTimer(found);
      found = { source: model.source, choices: new Map(), previews: new Map() };
      cards.set(model.key, found);
    }
    const state = found;
    const current = () => !disposed && cards.get(model.key) === state;
    return renderCardView({
      view,
      model,
      callbacks,
      state,
      current,
      redraw: changed,
      prefix: JSON.stringify([model.key, model.panel]),
      t: (key) => i18n.T(key),
      system,
    });
  }

  return {
    render,
    reset(key) {
      if (disposed) return;
      if (key === undefined) {
        for (const state of cards.values()) clearCopyTimer(state);
        cards.clear();
      } else {
        const state = cards.get(key);
        if (state) clearCopyTimer(state);
        cards.delete(key);
      }
    },
    dispose,
  };
}
