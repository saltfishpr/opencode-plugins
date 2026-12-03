import { ComposerPill, Command, Panel, Plugin, SettingsPage, Style } from "@opencode/plugin/gui";
import css from "../gui.css?inline";
import { createSessionCommands } from "./commands.js";
import { definition } from "./definition.js";
import { startElicitationBridge } from "./elicitation.js";
import { createSessionHydrator } from "./hydrator.js";
import { createSessionPill } from "./pill/session-pill.js";
import { createProviderGuard } from "./provider-guard.js";
import { OpenSessions } from "./sessions/index.js";
import sessionsCss from "./sessions/sessions.css?inline";
import { Settings } from "./settings/index.js";
import { trackServerSelection } from "./settings/server-selection.js";
import { createTasksStore } from "./tasks/store.js";
import { createTaskPanel } from "./tasks/task-panel.js";
import { createTasksPill } from "./tasks/tasks-pill.js";

export default Plugin.define({
  ...definition,
  setup(ctx) {
    trackServerSelection(ctx);
    const hydrator = createSessionHydrator(ctx);
    const tasks = createTasksStore(ctx);
    const stopElicitations = startElicitationBridge(ctx);
    ctx.add(Style, `${css}\n${sessionsCss}`);
    createProviderGuard(ctx);
    createSessionCommands(ctx);
    ctx.add(ComposerPill, createSessionPill(ctx, hydrator));
    ctx.add(ComposerPill, createTasksPill(ctx, tasks));
    ctx.add(Panel, createTaskPanel(ctx, tasks));
    ctx.add(Command, {
      id: "open-session",
      get title() {
        return ctx.t("sessions.command");
      },
      get description() {
        return ctx.t("sessions.commandDescription");
      },
      keywords: "ACP open continue session 打开 继续 会话",
      get group() {
        return ctx.t("title");
      },
      run() {
        ctx.dialogs.open((dialog) => <OpenSessions hydrator={hydrator} close={dialog.close} />);
      },
    });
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
      tasks.dispose();
      hydrator.dispose();
    };
  },
});
