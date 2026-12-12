import type { Context, ServerRef } from "@opencode/plugin/gui";
import { createEffect, createSignal } from "solid-js";

// The host resolves per-server settings pages as URL server → the server Settings opened from → local → first. Plugins
// can read the URL and the mounted session but cannot write the route, so this selection follows the same order and
// keeps the page's own switcher as an override bound to the URL it was made under.
type Choice = {
  readonly id: string;
  readonly url: string | undefined;
};

export interface ServerSelection {
  /** Ids of the servers the app lists. Reactive. */
  ids(): readonly string[];
  /** The server this page should show; follows the host's own resolution order. Reactive. */
  selectedID(): string | undefined;
  /** The selected server's live ref. Reactive. */
  selected(): ServerRef | undefined;
  /** Switches the page to a server, overriding the host's resolution until the Settings visit ends. */
  select(id: string): void;
}

function settingsServer(path: string): string | undefined {
  const query = path.indexOf("?");
  if (query === -1) return undefined;
  return new URLSearchParams(path.slice(query + 1)).get("server") ?? undefined;
}

/** Follows the host's server selection for a server-scoped settings page. Call once during setup. */
export function createServerSelection(ctx: Context): ServerSelection {
  let lastSessionServer: string | undefined;
  let lastUrlServer: string | undefined;
  const [chosen, setChosen] = createSignal<Choice>();

  createEffect(() => {
    const path = ctx.router.path();
    const session = ctx.sessions.current();

    // Settings replaces the session screen before the page renders, so remember the last routed session's server.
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

  const ids = () => ctx.servers.list();

  const selectedID = () => {
    const available = ids();
    const url = settingsServer(ctx.router.path());
    const choice = chosen();
    const pageChoice = choice !== undefined && choice.url === url ? choice.id : undefined;
    const selected = [pageChoice, url, lastSessionServer].find((id) => id !== undefined && available.includes(id));
    if (selected !== undefined) return selected;

    return available.find((id) => ctx.servers.get(id)?.local) ?? available[0];
  };

  return {
    ids,
    selectedID,
    selected: () => ctx.servers.get(selectedID() ?? ""),
    select(id) {
      setChosen({ id, url: settingsServer(ctx.router.path()) });
    },
  };
}
