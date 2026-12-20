import { createActions } from "./actions";
import { createNavigator } from "./navigator";
import { createPrefs } from "./prefs";
import { createServerApi } from "./server-api";
import { createSessionData } from "./session-data";
import { renderNavigator } from "./view";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DIALOG_ID = "navigator";
const COMMAND_ID = "open";

export default plugin.defineWindow((ctx) => {
  const Dialog = ctx.GetService("Dialog");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal();
  const notify = () => {
    if (!task.signal.aborted) changed.Fire();
  };

  let controller: ReturnType<typeof createNavigator>;

  const api = createServerApi(ctx.GetService("Server"));
  const prefs = createPrefs(ctx.GetService("Store"));
  const data = createSessionData(ctx, api, (kind) => controller.onDataChanged(kind));
  const actions = createActions(ctx, {
    api,
    data,
    prefs,
    isDialogOpen: () => Dialog.IsOpen(DIALOG_ID),
    notify,
    opened: () => controller.close(),
  });
  controller = createNavigator(ctx, {
    data,
    prefs,
    actions,
    notify,
    version: () => changed.Version(),
    dialogId: DIALOG_ID,
  });

  function registerLocalized(): void {
    // Re-registering with the same id updates localized titles in place without closing an open dialog.
    ctx.AddCommand({
      id: COMMAND_ID,
      title: I18n.T("command"),
      keywords: "projects sessions navigator 项目 会话 导航",
      section: "navigation",
      bind: "mod+shift+s",
      // Returning `false` would hand the chord on to the built-in Archive session shortcut.
      run: () => controller.open(),
    });
    ctx.AddDialog({
      id: DIALOG_ID,
      title: I18n.T("title"),
      size: "tall",
      onDismiss: () => controller.deactivate(),
      render: (view) => renderNavigator(view, { pluginId: ctx.id, controller, I18n }),
    });
  }
  registerLocalized();
  const i18nConn = I18n.Changed.Connect(registerLocalized);

  ctx.AddSlot({
    id: COMMAND_ID,
    at: "session.header",
    order: 30,
    render: (view) =>
      view.Memo("ps-header", `${I18n.Locale().id}|${Theme.Current().id}|${view.dark}`, () =>
        ui.iconButton({
          key: "ps-open",
          icon: "folder",
          label: I18n.T("command"),
          help: I18n.T("command"),
          keybind: `${ctx.id}.${COMMAND_ID}`,
          variant: "ghost-muted",
          size: "large",
          onPress: () => controller.open(),
        }),
      ),
  });

  ctx.BindHotState(
    () => controller.saveHotState(),
    (raw: unknown) => controller.loadHotState(raw),
  );

  ctx.Disposing.Connect(() => {
    i18nConn.Disconnect();
    controller.dispose();
  });
});
