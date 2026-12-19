import { createActions } from "./actions";
import { createNavigator } from "./navigator";
import { createPrefs } from "./prefs";
import { createServerApi } from "./server-api";
import { createSessionStatus } from "./session-status";
import { createSessionStore } from "./session-store";
import { createVcsBranches } from "./vcs-branch";
import { renderNavigator, type NavigatorViewState } from "./view";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DIALOG_ID = "navigator";
const COMMAND_ID = "open";
const CLOCK_SECONDS = 60;

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Servers = ctx.GetService("Servers");
  const Dialog = ctx.GetService("Dialog");
  const I18n = ctx.GetService("I18n");
  const Theme = ctx.GetService("Theme");
  const System = ctx.GetService("System");

  const changed = ctx.CreateSignal();
  const notify = () => {
    if (!task.signal.aborted) changed.Fire();
  };

  let active = false;
  let now = System.Now();
  let clock: TaskHandle | undefined;
  let pendingActivate: TaskHandle | undefined;
  let pendingFocus: TaskHandle | undefined;
  let hiddenConn: Connection | undefined;
  const viewState: NavigatorViewState = {};

  const api = createServerApi(ctx.GetService("Server"));
  const prefs = createPrefs(ctx.GetService("Store"));
  const store = createSessionStore(ctx, api, () => {
    if (!active || task.signal.aborted) return;
    nav.onStoreChanged();
    notify();
  });
  const status = createSessionStatus(ctx, notify);
  const branches = createVcsBranches(ctx, notify);
  const actions = createActions(ctx, { api, store, prefs, notify, opened: close });
  const nav = createNavigator(ctx, { store, prefs, actions, notify, close });

  function tick(): void {
    clock = task.delay(CLOCK_SECONDS, () => {
      clock = undefined;
      if (!active || task.signal.aborted) return;
      now = System.Now();
      notify();
      tick();
    });
  }

  function activate(): void {
    if (active) return;
    active = true;
    now = System.Now();
    hiddenConn = prefs.onHiddenChanged(() => nav.onHiddenChanged());
    store.activate();
    status.start();
    branches.start();
    tick();
    notify();
  }

  function deactivate(): void {
    pendingActivate?.cancel();
    pendingActivate = undefined;
    pendingFocus?.cancel();
    pendingFocus = undefined;
    viewState.visibleRange = undefined;
    store.deactivate();
    if (!active) return;
    active = false;
    clock?.cancel();
    clock = undefined;
    hiddenConn?.Disconnect();
    hiddenConn = undefined;
    actions.reset();
    status.stop();
    branches.stop();
  }

  function open(): void {
    if (Dialog.IsOpen(DIALOG_ID)) return;
    // The dialog may have closed without `onDismiss`, such as when the host replaced it.
    deactivate();
    nav.reset();
    activate();
    Dialog.Open(DIALOG_ID);
    pendingFocus = task.defer(() => {
      pendingFocus = undefined;
      if (!task.signal.aborted && active && Dialog.IsOpen(DIALOG_ID)) nav.editor.Focus();
    });
  }

  function close(): void {
    deactivate();
    if (Dialog.IsOpen(DIALOG_ID)) Dialog.Close();
  }

  function registerLocalized(): void {
    // Re-registering with the same id updates localized titles in place without closing an open dialog.
    ctx.AddCommand({
      id: COMMAND_ID,
      title: I18n.T("command"),
      keywords: "projects sessions navigator 项目 会话 导航",
      section: "navigation",
      bind: "mod+shift+s",
      // Returning `false` would hand the chord on to the built-in Archive session shortcut.
      run: () => {
        open();
      },
    });
    ctx.AddDialog({
      id: DIALOG_ID,
      title: I18n.T("title"),
      size: "tall",
      onDismiss: deactivate,
      render: (view) => {
        // The host keeps the dialog open across a hot reload; the new code picks up where it was.
        if (!active) {
          pendingActivate ??= task.defer(() => {
            pendingActivate = undefined;
            if (!task.signal.aborted && Dialog.IsOpen(DIALOG_ID)) activate();
          });
        }
        return renderNavigator(view, {
          pluginId: ctx.id,
          nav,
          prefs,
          actions,
          status,
          branches,
          viewState,
          Sessions,
          I18n,
          Servers,
          Theme,
          now,
          version: changed.Version(),
        });
      },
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
          onPress: () => open(),
        }),
      ),
  });

  ctx.BindHotState(
    () => nav.saveHotState(),
    (raw: unknown) => nav.loadHotState(raw),
  );

  ctx.Disposing.Connect(() => {
    i18nConn.Disconnect();
    nav.dispose();
    deactivate();
  });
});
