import { createServerSelection } from "@saltfishpr/opencode-shared-gui";

import { registerSettingsPage } from "./settings/page";
import { createAcpState } from "./store/acp-state";
import { registerComposerPill } from "./tasks/composer-pill";
import { registerTasksPanel } from "./tasks/panel";

const plugin = require("@opencode/plugin");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export default plugin.defineWindow((ctx) => {
  const servers = createServerSelection(ctx);
  const state = createAcpState(ctx);
  registerSettingsPage(ctx, servers);

  ctx.BindHotState(
    () => ({
      version: 1,
      serverKey: servers.selectedKey() ?? null,
      ...state.saveHotState(),
    }),
    (raw: unknown) => {
      if (task.signal.aborted || !isRecord(raw) || raw.version !== 1) return;
      if (
        typeof raw.serverKey === "string" &&
        raw.serverKey.length > 0 &&
        raw.serverKey.length <= 512 &&
        raw.serverKey !== servers.selectedKey()
      ) {
        servers.select(raw.serverKey);
      }
      state.loadHotState(raw);
    },
  );

  registerComposerPill(ctx, state);
  registerTasksPanel(ctx, state);
});
