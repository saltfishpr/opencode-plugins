import { renderFooterBar } from "./bar";
import { createBranchReader, normalizeServerKey } from "./data";
import { registerFooterSettings } from "./settings";
import { createInitialDisplay, normalizeDisplay } from "./state";

const plugin = require("@opencode/plugin");

export default plugin.defineWindow((ctx) => {
  const Store = ctx.GetService("Store");
  const Servers = ctx.GetService("Servers");
  const Theme = ctx.GetService("Theme");
  const Layout = ctx.GetService("Layout");
  const System = ctx.GetService("System");
  const Toast = ctx.GetService("Toast");
  const I18n = ctx.GetService("I18n");

  const displayStore = Store.Value("display", createInitialDisplay());
  const readBranch = createBranchReader(ctx);

  registerFooterSettings(ctx, displayStore);

  ctx.AddSlot({
    id: "bar",
    at: "window.bottom",
    order: 100,
    render(view, props) {
      const state = normalizeDisplay(displayStore.Get());
      // Home and new-session draft views already display project, directory, and branch beside the composer.
      if (!state.enabled || !props.sessionId) {
        readBranch();
        return null;
      }

      const serverKey = normalizeServerKey(props.server) ?? normalizeServerKey(Servers.Current());
      const directory = props.directory;
      const server = Servers.List().find((item) => item.key === serverKey);
      const health = serverKey ? Servers.Health(serverKey) : null;
      const branch = readBranch(serverKey, state.items.branch.enabled ? directory : undefined);

      const version = [
        displayStore.Version(),
        serverKey,
        server?.name,
        server?.state,
        health?.healthy,
        health?.checking,
        health?.incompatible,
        directory,
        branch,
        props.width,
        I18n.Locale().id,
        Theme.Current().id,
        view.dark,
      ].join(":");

      return view.Memo("opencode-footer-slot", version, () =>
        renderFooterBar(
          {
            preview: false,
            state,
            server,
            serverKey,
            health,
            directory,
            branch,
            width: props.width,
            t: (key) => I18n.T(key),
            onOpenServers: () => {
              Layout.OpenSettings("servers");
            },
            onCopyPath: (fullPath, displayPath) => {
              System.CopyText(fullPath);
              Toast.Info(I18n.T("common.copied"), displayPath);
            },
            onCopyBranch: (branchName) => {
              System.CopyText(branchName);
              Toast.Info(I18n.T("common.copied"), branchName);
            },
          },
          view,
        ),
      );
    },
  });
});
