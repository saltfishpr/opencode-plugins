import { Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import css from "./gui.css?inline";
import { definition } from "./gui/definition.js";
import { Settings } from "./gui/settings/index.js";
import { trackServerSelection } from "./gui/settings/server-selection.js";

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
  },
});
