import ui from "@opencode/ui";

import type { CardDocument } from "../shared/display";
import type { InputValue, OpenUIInputs } from "../shared/inputs";
import { CalloutTimers } from "./callouts";
import { renderCardView, type CardViewState } from "./card-views";
import { clearFieldState, createFieldState, syncFieldDocument } from "./field-state";

export interface CardRenderModel {
  key: string;
  source: string;
  document?: CardDocument;
  phase: "idle" | "pending" | "ready" | "failed";
  notice?: string;
  diagnostic?: string;
  pendingInputs?: OpenUIInputs;
  rememberInputs?: boolean;
  inputTransferNotice?: string;
  interactive: boolean;
  panel: boolean;
}

export interface CardRenderCallbacks {
  onRemember?(remember: boolean): void;
  stillCurrent?(): boolean;
  onEdit?(binding: string, value: InputValue): void;
  onOpenPanel?(): void;
  onRestore?(): void;
}

export interface CardRenderer {
  readonly panelRevision: number;
  render(view: View, model: CardRenderModel, callbacks: CardRenderCallbacks): UiNode;
  hidePanel(): void;
  reset(key?: string): void;
  dispose(): void;
}

interface CardState extends CardViewState {
  source: string;
}

function release(state: CardState) {
  clearFieldState(state.fields);
  state.callouts.clear();
}

export function createCardRenderer(ctx: WindowContext, changed: () => void): CardRenderer {
  const i18n = ctx.GetService("I18n");
  const cards = new Map<string, CardState>();
  let visiblePanel: string | undefined;
  let panelRevision = 0;
  let disposed = false;

  function hidePanel() {
    if (visiblePanel === undefined) return;
    cards.get(visiblePanel)?.callouts.update(true, new Map());
    visiblePanel = undefined;
    panelRevision++;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const state of cards.values()) release(state);
    cards.clear();
    disposal.Disconnect();
  }
  const disposal = ctx.Disposing.Connect(dispose);

  function render(view: View, model: CardRenderModel, callbacks: CardRenderCallbacks): UiNode {
    if (disposed) return ui.col({});
    if (model.panel && visiblePanel !== model.key) {
      hidePanel();
      visiblePanel = model.key;
    }
    let found = cards.get(model.key);
    if (!found || found.source !== model.source) {
      if (found) release(found);
      found = {
        source: model.source,
        choices: new Map(),
        callouts: new CalloutTimers(),
        fields: createFieldState(),
      };
      cards.set(model.key, found);
    }
    const state = found;
    syncFieldDocument(state.fields, model.document);
    const current = () => !disposed && cards.get(model.key) === state && (!model.panel || visiblePanel === model.key);
    return renderCardView({
      windowCtx: ctx,
      view,
      model,
      callbacks,
      state,
      current,
      redraw: changed,
      prefix: JSON.stringify([model.key, model.panel]),
      t: (key) => i18n.T(key),
    });
  }

  return {
    get panelRevision() {
      return panelRevision;
    },
    render,
    hidePanel,
    reset(key) {
      if (disposed) return;
      if (key === undefined) {
        for (const state of cards.values()) release(state);
        cards.clear();
      } else {
        const state = cards.get(key);
        if (state) release(state);
        cards.delete(key);
      }
    },
    dispose,
  };
}
