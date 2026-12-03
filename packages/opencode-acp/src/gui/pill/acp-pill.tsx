import { ComposerPill, type ComposerPillProps, type ComposerPillView } from "@opencode/plugin/gui";
import { createEffect, createSignal } from "solid-js";
import { AcpRpc, type SessionStateView } from "../../rpc.js";
import type { GuiContext } from "../definition.js";
import { retryUnavailable, waitForLocation } from "../shared/location.js";
import { AcpPillMenu } from "./acp-pill-menu.js";

function keyOf(session: {
  readonly server: { readonly id: string };
  readonly id: string;
  readonly directory: string;
}): string {
  return `${session.server.id}:${session.id}:${session.directory}`;
}

/** The ACP composer pill: eager restore, status, and the per-session mode menu. */
export function AcpPill(ctx: GuiContext): ComposerPill {
  const [states, setStates] = createSignal<Record<string, SessionStateView>>({});
  const [saving, setSaving] = createSignal<string>();
  const pending = new Set<string>();

  createEffect(() => {
    const session = ctx.sessions.current();
    if (session === undefined) return;
    const key = keyOf(session);
    if (pending.has(key)) return;
    pending.add(key);
    void (async () => {
      try {
        await waitForLocation(session.server, session.directory);
        const state = await retryUnavailable(() =>
          session.server.client
            .rpc(AcpRpc)
            .ensureSession(
              { sessionID: session.id },
              { location: { directory: session.directory }, signal: AbortSignal.timeout(30_000) },
            ),
        );
        setStates((previous) => ({ ...previous, [key]: state }));
      } catch {
        // The pill stays hidden until this session can be read.
      } finally {
        pending.delete(key);
      }
    })();
  });

  const change = async (session: ComposerPillProps["session"], configID: string, value: string | boolean) => {
    const key = keyOf(session);
    setSaving(key);
    try {
      const state = await retryUnavailable(() =>
        session.server.client
          .rpc(AcpRpc)
          .setSessionOption(
            { sessionID: session.id, configID, value },
            { location: { directory: session.directory }, signal: AbortSignal.timeout(15_000) },
          ),
      );
      setStates((previous) => ({ ...previous, [key]: state }));
    } finally {
      setSaving(undefined);
    }
  };

  const view = (session: ComposerPillProps["session"]): ComposerPillView | undefined => {
    const state = states()[keyOf(session)];
    if (state === undefined) return undefined;
    if (state.status === "unbound" && state.agentID === undefined) return undefined;
    const name = state.agentName ?? "ACP";
    return {
      label:
        state.status === "ready" || state.status === "unbound"
          ? name
          : `${name} · ${ctx.t(`pill.status.${state.status}`)}`,
      tone:
        state.status === "readonly" || state.status === "unavailable"
          ? "danger"
          : state.status === "connecting" || state.status === "incomplete"
            ? "warning"
            : "success",
      title: state.reason === undefined ? undefined : ctx.t(`pill.reason.${state.reason}`),
    };
  };

  return {
    id: "acp-session",
    order: 10,
    show(input) {
      return view(input.session);
    },
    menu(input) {
      return (
        <AcpPillMenu
          ctx={ctx}
          state={states()[keyOf(input.session)]}
          saving={saving() === keyOf(input.session)}
          onChange={(configID, value) => void change(input.session, configID, value)}
        />
      );
    },
  };
}
