import { createServerSelection } from "@saltfishpr/opencode-shared-gui";

import { registerSettingsPage } from "./settings/page";
import { createAcpState } from "./store/acp-state";
import { registerComposerPill } from "./tasks/composer-pill";
import { registerTasksPanel } from "./tasks/panel";

const plugin = require("@opencode/plugin");

export default plugin.defineWindow((ctx) => {
  const servers = createServerSelection(ctx);
  const state = createAcpState(ctx);
  const agentDialog = registerSettingsPage(ctx, servers);

  ctx.BindHotState(
    () => ({
      ...state.saveHotState(),
      serverKey: servers.selectedKey() ?? null,
      agentDraft: agentDialog.saveHotState(),
    }),
    (raw: unknown) => {
      if (!state.loadHotState(raw)) return;
      if (typeof raw.serverKey === "string" && raw.serverKey !== servers.selectedKey()) servers.select(raw.serverKey);
      agentDialog.loadHotState(raw.agentDraft);
    },
  );

  registerComposerPill(ctx, state);
  registerTasksPanel(ctx, state);
});
