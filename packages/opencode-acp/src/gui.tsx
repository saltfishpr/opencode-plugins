import { Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import css from "./gui.css?inline";
import { definition } from "./gui/definition.js";
import { Settings } from "./gui/settings/index.js";
import { trackServerSelection } from "./gui/settings/server-selection.js";
import { registerComposerPill } from "./gui/tasks/composer-pill.js";
import { registerTasksPanel } from "./gui/tasks/panel.js";
import { createAcpTaskStore } from "./gui/tasks/task-store.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    trackServerSelection(ctx);
    ctx.add(Style, css);
    ctx.add(SettingsPage, {
      id: "acp",
      get title() {
        return ctx.t("title");
      },
      get entries() {
        return [{ id: "acp-log", title: ctx.t("logLevel"), keywords: "ACP log level" }];
      },
      render: () => <Settings />,
    });

    const taskStore = createAcpTaskStore(ctx);
    registerComposerPill(ctx, taskStore);
    registerTasksPanel(ctx, taskStore);
  },
});
