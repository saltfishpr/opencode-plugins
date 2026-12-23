import ui from "@opencode/ui";

import { prepareAction, type Action, type SelectedItem } from "../shared/actions";
import type { DisplayNode } from "../shared/display";
import type { CardViewContext } from "./card-views";
import { hasDirtyFields, reviewForm } from "./field-state";

export type FormNode = Extract<DisplayNode, { kind: "form" }>;

class ActionBlocked extends Error {}

let reviewID = 0;

/** Called only by a user gesture. All drafts remain editable; no step sends a message. */
export async function runAction(
  view: CardViewContext,
  action: Action,
  form?: FormNode,
  selectedItem?: SelectedItem,
  includeData = true,
): Promise<void> {
  const { ctx, state, t } = view;
  if (state.actionPending || !view.current()) return;
  state.actionPending = true;
  const i18n = ctx.GetService("I18n");
  const toast = ctx.GetService("Toast");
  let completed = 0;
  const check = () => {
    if (
      !view.current() ||
      !view.model.interactive ||
      view.model.phase !== "ready" ||
      view.callbacks.stillCurrent?.() !== true
    )
      throw new ActionBlocked("actions.stale");
    if (hasDirtyFields(state.fields)) throw new ActionBlocked("actions.dirty");
    const review = form && reviewForm(form, state.fields);
    if (review && !review.valid) throw new ActionBlocked("actions.invalidForm");
    return review;
  };
  try {
    const review = check();
    const extras = {
      ...(selectedItem && { selectedItem }),
      ...(form && review && Object.keys(review.fields).length && { form: { name: form.name, fields: review.fields } }),
    };
    const hasContext = action.steps.some(
      (s) => s.kind === "draft" && (s.context !== undefined || extras.form || selectedItem),
    );
    const plan = includeData
      ? action
      : { steps: action.steps.map((s) => (s.kind === "draft" ? { kind: "draft" as const, message: s.message } : s)) };
    const steps = prepareAction(plan, includeData ? extras : {}, t("actions.data"));
    if (!steps) throw new ActionBlocked("actions.tooLong");
    const composer = ctx.GetService("Composer"),
      system = ctx.GetService("System");
    const canAppend = () =>
      !!composer?.Active?.() &&
      typeof composer.Text === "function" &&
      typeof composer.Selection === "function" &&
      typeof composer.SetSelection === "function" &&
      typeof composer.InsertText === "function";
    const hasDraft = steps.some((s) => s.kind === "draft");
    const insertInComposer = hasDraft && canAppend();
    if (hasContext || steps.length > 1 || steps[0]?.kind === "openUrl") {
      const draftLabel = t(insertInComposer ? "actions.insert" : "actions.copy");
      const preview = steps.map(
        (s, i) =>
          `${i + 1}. ${s.kind === "openUrl" ? t("actions.openUrl") : draftLabel}\n${s.kind === "openUrl" ? s.url : s.text}`,
      );
      const session = ctx.GetService("Sessions")?.Routed();
      const title = t("actions.review");
      let body = [session?.title || session?.id, ...preview].filter(Boolean).join("\n\n");
      if (body.length > 480 || body.split("\n").length > 18) {
        if (!(await readLongPreview(view, title, body))) return;
        check();
        body = t("actions.confirmReviewed");
      }
      const ok = await ctx.GetService("Dialog").ConfirmAsync({
        title,
        body,
        confirmLabel:
          steps.length > 1
            ? i18n.T("actions.run", { count: steps.length })
            : steps[0]?.kind === "openUrl"
              ? t("actions.openUrl")
              : draftLabel,
        cancelLabel: t("actions.cancel"),
      });
      if (!ok) return;
    }
    let previousDraft: string | undefined;
    let clipboard = "";
    let copied = false;
    for (const step of steps) {
      check();
      if (hasDraft && canAppend() !== insertInComposer) throw new ActionBlocked("actions.destinationChanged");
      if (step.kind === "openUrl") {
        system.OpenExternal(step.url);
      } else if (!insertInComposer) {
        clipboard = copied ? `${clipboard}\n\n${step.text}` : step.text;
        system.CopyText(clipboard);
        copied = true;
      } else {
        // Host composer writes are queued. Between synchronous steps its getters can still return the first selection.
        const previous = previousDraft ?? composer.Text();
        if (previousDraft === undefined) {
          const end = previous.length;
          const range = composer.Selection();
          if ((range.start !== end || range.stop !== end) && !composer.SetSelection(end, end))
            throw new ActionBlocked("actions.selection");
        }
        const separator = !previous || previous.endsWith("\n\n") ? "" : previous.endsWith("\n") ? "\n" : "\n\n";
        composer.InsertText(separator + step.text);
        previousDraft = step.text || separator || previous;
      }
      completed++;
    }
    if (previousDraft !== undefined && view.current() && view.callbacks.stillCurrent?.()) composer.Focus();
    toast?.Success(
      t(
        copied
          ? "actions.copied"
          : steps.length > 1
            ? "actions.completed"
            : previousDraft !== undefined
              ? "actions.inserted"
              : "actions.opened",
      ),
    );
  } catch (error) {
    if (view.current())
      toast?.Error(
        t(error instanceof ActionBlocked ? error.message : "actions.failed"),
        i18n.T("actions.progress", { completed, remaining: action.steps.length - completed }),
      );
  } finally {
    state.actionPending = false;
    if (view.current()) view.redraw();
  }
}

// ConfirmAsync has a non-scrolling body. Keep long previews readable and its final confirmation reachable.
async function readLongPreview(view: CardViewContext, title: string, body: string): Promise<boolean> {
  const { ctx, t } = view;
  const id = `action-review-${++reviewID}`;
  const dialog = ctx.GetService("Dialog");
  let finish!: (proceed: boolean) => void;
  const result = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const panel = ctx.AddDialog({
    id,
    title,
    size: "large",
    onDismiss: () => finish(false),
    render: (host) =>
      ui.col({ h: "full", minH: 0, pad: 16, gap: 12 }, [
        ui.text(title, { role: "heading", weight: "semibold" }),
        ui.col({ grow: 1, shrink: true, minH: 0, scrollY: true }, [ui.text(body, { wrap: true, selectable: true })]),
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ text: t("actions.cancel"), onPress: host.Handler(() => finish(false)) }),
          ui.button({ text: t("actions.continue"), variant: "primary", onPress: host.Handler(() => finish(true)) }),
        ]),
      ]),
  });
  const disposal = ctx.Disposing.Connect(() => finish(false));
  try {
    dialog.Open(id);
    return await result;
  } finally {
    disposal.Disconnect();
    if (dialog.IsOpen(id)) dialog.Close();
    panel.Withdraw();
  }
}
