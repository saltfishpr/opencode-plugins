import { createEffect, untrack } from "solid-js";
import { isReadOnlyProvider, providerOf } from "../provider-policy.js";
import type { GuiContext } from "./definition.js";
import { hasConversation, isAcpProviderID, recordedProvider } from "./shared/session.js";

/**
 * Keeps the composer on the provider the conversation started with. The host's
 * model picker cannot hide rows, so an incompatible selection is restored and
 * explained with a toast.
 */
export function createProviderGuard(ctx: GuiContext): void {
  createEffect(() => {
    const session = ctx.sessions.current();
    const screen = ctx.screen.current();
    if (session === undefined || screen === undefined) return;

    const selected = screen.composer.model();
    if (selected === undefined || !hasConversation(session)) return;

    const isAcp = (providerID: string) => isAcpProviderID(session, providerID);
    const recorded = recordedProvider(session);
    if (recorded === undefined || isReadOnlyProvider(recorded, isAcp)) return;
    if (providerOf(selected.providerID, isAcp) === recorded) return;

    const committed = session.server.data.session.get(session.id)?.model;
    if (committed !== undefined && providerOf(committed.providerID, isAcp) === recorded) {
      untrack(() =>
        screen.composer.setModel({
          providerID: committed.providerID,
          modelID: committed.id,
          ...(committed.variant === undefined ? {} : { variant: committed.variant }),
        }),
      );
    }

    ctx.toast.show({
      title: ctx.t("restriction.title"),
      description: ctx.t("restriction.switchBlocked"),
      variant: "error",
    });
  });
}
