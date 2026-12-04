import { ComposerPill, Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import css from "../gui.css?inline";
import { definition } from "./definition.js";
import { startElicitationBridge } from "./elicitation.js";
import { Settings } from "./settings/index.js";
import { trackServerSelection } from "./settings/server-selection.js";
import { TaskPill } from "./task-pill.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    trackServerSelection(ctx);
    ctx.add(Style, css);
    ctx.add(ComposerPill, TaskPill(ctx));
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
    return startElicitationBridge(ctx);
  },
});
