import plugin from "@opencode/plugin";

import { HINT_PREFIX } from "../src/hint";
import { suggestNext } from "./rpc-client";

interface Entry {
  version: number;
  status: "loading" | "ready";
  suggestion: string | null;
  dismissed: boolean;
  requestId: number;
}

function sessionKey(session: Session): string {
  return `${session.serverId}\n${session.id}`;
}

export default plugin.defineWindow((ctx) => {
  const App = ctx.GetService("App");
  if (App.PluginOptions().enabled === false) return;

  const Composer = ctx.GetService("Composer");
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const I18n = ctx.GetService("I18n");
  const entries = new Map<string, Entry>();
  let activeKey: string | null = null;
  let lastShown: string | null = null;
  let requestId = 0;
  let timer: ReturnType<typeof task.delay> | undefined;
  let pollTimer: ReturnType<typeof task.delay> | undefined;

  function routedSession(): Session | null {
    const route = App.Route();
    if (route.kind !== "session") return null;
    const session = Sessions.Routed();
    if (!session?.id || (route.sessionId && route.sessionId !== session.id)) return null;
    return session;
  }

  function visibleSuggestion(): string | null {
    const session = routedSession();
    if (!session || session.busy || App.PluginOptions().enabled === false) return null;
    const entry = entries.get(sessionKey(session));
    if (
      entry?.version !== session.messagesVersion ||
      entry.status !== "ready" ||
      entry.dismissed ||
      !entry.suggestion
    ) {
      return null;
    }
    if (!Composer.Active() || !Composer.Focused() || !Composer.IsEmpty() || Composer.Composing() || Composer.Picker()) {
      return null;
    }
    return entry.suggestion;
  }

  function stopPoll(): void {
    pollTimer?.cancel();
    pollTimer = undefined;
  }

  function clearGhost(): void {
    lastShown = null;
    stopPoll();
    Composer.ClearGhostText();
  }

  function shouldPoll(): boolean {
    const session = routedSession();
    if (!session || session.busy) return false;
    const entry = entries.get(sessionKey(session));
    return (
      entry?.version === session.messagesVersion &&
      entry.status === "ready" &&
      entry.suggestion !== null &&
      !entry.dismissed &&
      Composer.Active() &&
      Composer.Focused()
    );
  }

  function schedulePoll(): void {
    if (pollTimer !== undefined || task.signal.aborted) return;
    pollTimer = task.delay(0.25, () => {
      pollTimer = undefined;
      if (!task.signal.aborted) reconcile();
    });
  }

  function reconcile(): void {
    const text = visibleSuggestion();
    if (text !== lastShown) {
      if (text === null) {
        clearGhost();
      } else {
        lastShown = text;
        Composer.SetGhostText(text, { kind: "suggestion" });
      }
    }
    if (shouldPoll()) schedulePoll();
    else stopPoll();
  }

  function dismiss(): void {
    const session = routedSession();
    const entry = session && entries.get(sessionKey(session));
    if (entry) entry.dismissed = true;
    clearGhost();
  }

  function invalidateCurrent(): void {
    const session = routedSession();
    if (session) entries.delete(sessionKey(session));
    cancelTimer();
    clearGhost();
  }

  async function ensureSuggestion(): Promise<void> {
    const session = routedSession();
    if (!session || session.busy) return;
    const key = sessionKey(session);
    if (entries.get(key)?.version === session.messagesVersion) return;
    const entry: Entry = {
      version: session.messagesVersion,
      status: "loading",
      suggestion: null,
      dismissed: false,
      requestId: ++requestId,
    };
    entries.set(key, entry);
    reconcile();
    const result = await suggestNext(
      Server,
      { sessionID: session.id },
      { server: session.serverId, directory: session.directory },
    );
    if (entries.get(key)?.requestId !== entry.requestId || entry.status !== "loading") return;
    const current = routedSession();
    if (!current || sessionKey(current) !== key) return;
    entry.suggestion = result.ok ? result.output.suggestion : null;
    entry.status = "ready";
    reconcile();
  }

  function cancelTimer(): void {
    timer?.cancel();
    timer = undefined;
  }

  function scheduleSuggestion(session: Session): void {
    cancelTimer();
    const key = sessionKey(session);
    timer = task.delay(0.3, () => {
      timer = undefined;
      const current = routedSession();
      if (!current || sessionKey(current) !== key || current.busy) return;
      void ensureSuggestion();
      reconcile();
    });
  }

  function syncRoute(): void {
    const session = routedSession();
    const key = session ? sessionKey(session) : null;
    if (activeKey !== key) {
      cancelTimer();
      if (activeKey !== null) {
        const previous = entries.get(activeKey);
        if (previous?.status === "loading") {
          if (previous.dismissed) previous.status = "ready";
          else entries.delete(activeKey);
        }
      }
      activeKey = key;
    }
    clearGhost();
    if (!timer) void ensureSuggestion();
    reconcile();
  }

  Sessions.RoutedChanged.Connect(syncRoute);
  App.RouteChanged.Connect(syncRoute);
  Server.OnEvent("session.execution.", { server: "*" }).Connect((event) => {
    const session = routedSession();
    if (!session || event.serverId !== session.serverId || event.data?.sessionID !== session.id) return;
    if (event.type === "session.execution.started") {
      invalidateCurrent();
    } else if (event.type === "session.execution.succeeded") {
      scheduleSuggestion(session);
    } else if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
      cancelTimer();
      dismiss();
    }
  });
  Server.OnEvent("session.status", { server: "*" }).Connect((event) => {
    const session = routedSession();
    if (
      event.type !== "session.status" ||
      !session ||
      event.serverId !== session.serverId ||
      event.data?.sessionID !== session.id
    )
      return;
    const status = event.data.status?.type;
    if (status === "busy") {
      invalidateCurrent();
    } else if (status === "idle") {
      scheduleSuggestion(session);
    }
  });
  Composer.Submitted.Connect(invalidateCurrent);
  Composer.TextChanged.Connect(reconcile);
  Composer.FocusChanged.Connect(reconcile);
  Composer.PickerChanged.Connect(reconcile);

  const enabled = () => visibleSuggestion() !== null;
  function registerCommands(): void {
    ctx.AddCommand({
      id: "accept",
      title: I18n.T("acceptSuggestion"),
      bind: "tab",
      editable: true,
      hidden: true,
      enabled,
      run: () => {
        const suggestion = visibleSuggestion();
        if (suggestion === null) return false;
        Composer.SetText(suggestion.startsWith(HINT_PREFIX) ? suggestion.slice(HINT_PREFIX.length) : suggestion);
        Composer.Focus();
        Composer.RevealCaret();
        dismiss();
        return true;
      },
    });
    ctx.AddCommand({
      id: "dismiss",
      title: I18n.T("dismissSuggestion"),
      bind: "escape",
      editable: true,
      hidden: true,
      enabled,
      run: () => {
        if (!enabled()) return false;
        dismiss();
        return true;
      },
    });
  }

  registerCommands();
  I18n.Changed.Connect(registerCommands);
  ctx.Disposing.Connect(() => {
    cancelTimer();
    stopPoll();
    entries.clear();
    clearGhost();
  });
  syncRoute();
});
