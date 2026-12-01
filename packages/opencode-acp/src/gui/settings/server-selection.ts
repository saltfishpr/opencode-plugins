import { createEffect, createSignal } from "solid-js";
import type { GuiContext } from "../definition.js";

// Mirrors the host's per-server Settings choice as far as the plugin API allows: the Settings URL carries the
// server its own pages share, and a mounted session identifies the server Settings was opened from. The host's
// Settings surface, Home selection and route writes are not exposed to plugins.
let lastSessionServer: string | undefined;
const [chosen, setChosen] = createSignal<string>();

/** Follows the routed session, because Settings replaces the session screen before the page renders. */
export function trackServerSelection(ctx: GuiContext): void {
  createEffect(() => {
    const path = ctx.router.path();
    const session = ctx.sessions.current();

    if (session !== undefined) lastSessionServer = session.server.id;
    // The host's Settings server lives in the URL, so a page choice ends with the Settings visit.
    if (path !== "" && !path.startsWith("/settings")) setChosen(undefined);
  });
}

export function chooseServer(id: string): void {
  setChosen(id);
}

function settingsServer(path: string): string | undefined {
  const query = path.indexOf("?");
  if (query === -1) return undefined;
  return new URLSearchParams(path.slice(query + 1)).get("server") ?? undefined;
}

export function resolveServerID(ctx: GuiContext, available: readonly string[]): string | undefined {
  const selected = [chosen(), settingsServer(ctx.router.path()), lastSessionServer].find(
    (id) => id !== undefined && available.includes(id),
  );
  if (selected !== undefined) return selected;

  return available.find((id) => ctx.servers.get(id)?.local) ?? available[0];
}
