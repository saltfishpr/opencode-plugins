import { Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import { createServerSelection } from "@saltfishpr/opencode-shared-gui";

import css from "./gui.css?inline";
import { definition, ToolCallRenderer } from "./gui/definition.js";
import { Settings } from "./gui/settings/index.js";
import { registerComposerPill } from "./gui/tasks/composer-pill.js";
import { registerTasksPanel } from "./gui/tasks/panel.js";
import { createAcpTaskStore } from "./gui/tasks/task-store.js";
import { AgyToolCall } from "./gui/tasks/timeline/tool-call/index.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    const servers = createServerSelection(ctx);
    ctx.add(Style, css);
    ctx.add(SettingsPage, {
      id: "acp",
      get title() {
        return ctx.t("title");
      },
      get entries() {
        return [{ id: "acp-log", title: ctx.t("logLevel"), keywords: "ACP log level" }];
      },
      render: () => <Settings servers={servers} />,
    });

    ctx.add(ToolCallRenderer, { agentId: "agy", render: AgyToolCall });

    const taskStore = createAcpTaskStore(ctx);
    registerComposerPill(ctx, taskStore);
    registerTasksPanel(ctx, taskStore);
  },
});
