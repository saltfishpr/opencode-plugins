import { Plugin, ComposerPill, SettingsPage, Style } from "@opencode/plugin/gui";
import css from "../gui.css?inline";
import { definition } from "./definition.js";
import { startElicitationBridge } from "./elicitation.js";
import { AcpPill } from "./pill/acp-pill.js";
import { Settings } from "./settings/index.js";
import { trackServerSelection } from "./settings/server-selection.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    trackServerSelection(ctx);
    const stopElicitations = startElicitationBridge(ctx);
    ctx.add(Style, css);
    ctx.add(ComposerPill, AcpPill(ctx));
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

    return () => {
      stopElicitations();
    };
  },
});
