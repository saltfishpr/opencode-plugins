import { createEffect, createSignal } from "solid-js";
import type { GuiContext } from "../definition.js";

// The host resolves per-server pages as URL server → the server Settings opened from → local → first. Plugins can
// read the URL and the mounted session but cannot write the route, so this module follows the same order and keeps
// the page's own switcher as an override bound to the URL it was made under.
type Choice = {
  readonly id: string;
  readonly url: string | undefined;
};

let lastSessionServer: string | undefined;
const [chosen, setChosen] = createSignal<Choice>();

/** Follows the routed session, because Settings replaces the session screen before the page renders. */
export function trackServerSelection(ctx: GuiContext): void {
  let lastUrlServer: string | undefined;

  createEffect(() => {
    const path = ctx.router.path();
    const session = ctx.sessions.current();

    if (session !== undefined) lastSessionServer = session.server.id;

    if (path !== "") {
      const urlServer = settingsServer(path);
      // The host's own switcher writes the URL, so a change there ends the page-local override.
      if (urlServer !== lastUrlServer) {
        lastUrlServer = urlServer;
        setChosen(undefined);
      }
    }
    // The host's Settings server lives in the URL, so a page choice ends with the Settings visit.
    if (path !== "" && !path.startsWith("/settings")) setChosen(undefined);
  });
}

export function chooseServer(ctx: GuiContext, id: string): void {
  setChosen({
    id,
    url: settingsServer(ctx.router.path()),
  });
}

function settingsServer(path: string): string | undefined {
  const query = path.indexOf("?");
  if (query === -1) return undefined;
  return new URLSearchParams(path.slice(query + 1)).get("server") ?? undefined;
}

export function resolveServerID(ctx: GuiContext, available: readonly string[]): string | undefined {
  const url = settingsServer(ctx.router.path());
  const choice = chosen();
  const pageChoice = choice !== undefined && choice.url === url ? choice.id : undefined;
  const selected = [pageChoice, url, lastSessionServer].find((id) => id !== undefined && available.includes(id));
  if (selected !== undefined) return selected;

  return available.find((id) => ctx.servers.get(id)?.local) ?? available[0];
}
