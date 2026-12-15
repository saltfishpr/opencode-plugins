import { Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import { createServerSelection } from "@saltfishpr/opencode-shared-gui";

import { LIST_ROLE_KEYS, SINGLE_ROLE_KEYS } from "./config.js";
import css from "./gui.css?inline";
import { definition } from "./gui/definition.js";
import { Settings } from "./gui/settings.js";
import { roleEntryId } from "./gui/shared.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    const servers = createServerSelection(ctx);
    ctx.add(Style, css);
    ctx.add(SettingsPage, {
      id: "pstack",
      icon: "sliders",
      get title() {
        return ctx.t("title");
      },
      get entries() {
        return [
          {
            id: "pstack-budget",
            title: ctx.t("budget.label"),
            description: ctx.t("budget.description"),
            keywords: "pstack reasoning budget xhigh high medium small large",
          },
          ...[...SINGLE_ROLE_KEYS, ...LIST_ROLE_KEYS].map((role) => ({
            id: roleEntryId(role),
            title: ctx.t(`role.${role}.title`),
            description: ctx.t(`role.${role}.description`),
            keywords: `pstack model ${role}`,
          })),
        ];
      },
      render: () => <Settings servers={servers} />,
    });
  },
});
