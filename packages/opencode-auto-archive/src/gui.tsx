import { Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import { createServerSelection } from "@saltfishpr/opencode-shared-gui";

import css from "./gui.css?inline";
import { definition } from "./gui/definition.js";
import { Settings } from "./gui/settings.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    const servers = createServerSelection(ctx);
    ctx.add(Style, css);
    ctx.add(SettingsPage, {
      id: "auto-archive",
      icon: "archive",
      get title() {
        return ctx.t("title");
      },
      get entries() {
        return [
          { id: "auto-archive-enabled", title: ctx.t("enabled"), description: ctx.t("enabled.description") },
          { id: "auto-archive-idle-days", title: ctx.t("idleDays"), description: ctx.t("idleDays.description") },
          { id: "auto-archive-run-now", title: ctx.t("runNow"), description: ctx.t("runNow.description") },
        ];
      },
      render: () => <Settings servers={servers} />,
    });
  },
});
