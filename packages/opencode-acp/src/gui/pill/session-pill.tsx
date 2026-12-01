import {
  ComposerPill,
  type ComposerPillMenuProps,
  type ComposerPillView,
  type MountedSession,
} from "@opencode/plugin/gui";
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { AcpRpc, type SessionOptionView, type SessionStateView, type SessionSubagentView } from "../../rpc.js";
import type { GuiContext } from "../definition.js";
import type { SessionHydrator } from "../hydrator.js";
import { retryUnavailable, waitForLocation } from "../shared/location.js";
import { acpMetadataOf, isAcpSession } from "../shared/session.js";

const STATE_TIMEOUT_MS = 60_000;

const SUBAGENT_REFRESH_MS = 2_000;

const SESSION_ERRORS = new Set([
  "notFound",
  "unsupported",
  "unavailable",
  "loadFailed",
  "directoryMissing",
  "sessionBusy",
  "updatePlugin",
  "locationNotReady",
  "updateOpenCode",
  "hydrateFailed",
  "requestFailed",
  "aborted",
]);

type ModeLabels = (key: string, label: string | undefined) => void;

export function createSessionPill(ctx: GuiContext, hydrator: SessionHydrator): ComposerPill {
  const [modes, setModes] = createSignal<Record<string, string>>({});
  const [subagents, setSubagents] = createSignal<Record<string, readonly SessionSubagentView[]>>({});
  const lifetime = new AbortController();
  onCleanup(() => {
    lifetime.abort();
    setSubagents({});
  });

  const updateSubagents = (key: string, value: readonly SessionSubagentView[] | undefined) => {
    setSubagents((current) => updateRecord(current, key, value, sameSubagents));
  };

  const updateMode: ModeLabels = (key, label) => {
    setModes((current) => updateRecord(current, key, label, (a, b) => a === b));
  };

  // A mode the agent switched on its own shows on the pill as soon as the
  // session is routed, without starting the agent.
  createEffect(
    on(
      () => ctx.sessions.current(),
      (session) => {
        if (session === undefined || !isAcpSession(session)) return;
        void refreshModeLabel(session, lifetime.signal).then((label) => {
          if (label !== undefined) updateMode(session.key, label);
        });
      },
    ),
  );

  // An agent can switch modes during a turn without telling the picker; follow
  // the idle boundary to keep the pill's label current.
  createEffect(
    on(
      () => {
        const session = ctx.sessions.current();
        if (session === undefined || !isAcpSession(session)) return "";
        return `${session.key}:${sessionStatus(session)}`;
      },
      (value, previous) => {
        if (!value.endsWith(":idle") || previous === undefined || !previous.endsWith(":running")) return;
        const session = ctx.sessions.current();
        if (session === undefined || !isAcpSession(session)) return;
        void refreshModeLabel(session, lifetime.signal).then((label) => {
          if (label !== undefined) updateMode(session.key, label);
        });
      },
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => {
        const session = ctx.sessions.current();
        if (session === undefined || !isAcpSession(session)) return undefined;
        return `${sessionIdentity(session)}:${sessionStatus(session)}`;
      },
      (identity) => {
        if (identity === undefined) return;
        const session = ctx.sessions.current();
        if (session === undefined || !isAcpSession(session)) return;
        const target = session;

        let stopped = false;
        let active = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;

        function schedule() {
          if (stopped) return;
          // 子任务可能比主轮次活得更久，空闲时仍有活跃子任务就继续刷新。
          if (sessionStatus(target) !== "running" && active === 0) return;
          timer = setTimeout(() => void tick(), SUBAGENT_REFRESH_MS);
        }

        async function tick() {
          try {
            const view = await retryUnavailable(
              () => readSessionState(target, false, AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])),
              lifetime.signal,
            );
            if (stopped) return;
            if (view.status !== "ok" && view.status !== "cached") {
              active = 0;
              updateSubagents(target.key, []);
            } else {
              active = view.subagents.filter(
                (item) => item.state === "running" || item.state === "requires_action",
              ).length;
              updateSubagents(target.key, view.subagents);
            }
          } catch {
            // 读取失败时保留上一次的列表；正在运行时下一轮重试。
            if (!stopped) active = 0;
          } finally {
            schedule();
          }
        }

        void tick();
        onCleanup(() => {
          stopped = true;
          if (timer !== undefined) clearTimeout(timer);
        });
      },
    ),
  );

  return {
    id: "session",
    show(input): ComposerPillView | undefined {
      if (!isAcpSession(input.session)) return undefined;
      if (hydrator.hydrating(input.session.key)) return { label: ctx.t("pill.reloading"), icon: "sliders" };

      const base = modes()[input.session.key] ?? ctx.t("pill.title");
      const list = subagents()[input.session.key];
      const active = list?.filter((item) => item.state === "running" || item.state === "requires_action").length ?? 0;
      const label =
        list === undefined || active === 0
          ? base
          : `${base} · ${ctx.t("pill.subagentActive", { active, total: list.length })}`;
      return { label, icon: "sliders" };
    },
    menu(input: ComposerPillMenuProps) {
      return (
        <SessionPillMenu
          ctx={ctx}
          hydrator={hydrator}
          input={input}
          onMode={updateMode}
          subagents={() => subagents()[input.session.key]}
        />
      );
    },
  };
}

/** The name of the option that carries the session's mode, if the agent reports one. */
function modeOption(options: readonly SessionOptionView[]): SessionOptionView | undefined {
  return options.find((option) => option.id === "__mode" || option.category === "mode");
}

/** Model and thinking level belong to the model picker, not the pill. */
function isSessionOption(option: SessionOptionView): boolean {
  return (
    option.id !== "model" &&
    option.id !== "thought_level" &&
    option.category !== "model" &&
    option.category !== "thought_level"
  );
}

function modeName(state: SessionStateView | undefined): string | undefined {
  if (state === undefined) return undefined;
  const option = modeOption(state.options);
  if (option === undefined || typeof option.current !== "string") return undefined;
  return option.values?.find((value) => value.value === option.current)?.name;
}

function updateRecord<T>(
  current: Record<string, T>,
  key: string,
  value: T | undefined,
  same: (a: T, b: T) => boolean,
): Record<string, T> {
  if (value === undefined) {
    if (current[key] === undefined) return current;
    const next = { ...current };
    delete next[key];
    return next;
  }

  const previous = current[key];
  if (previous !== undefined && same(previous, value)) return current;
  return { ...current, [key]: value };
}

function sameSubagents(a: readonly SessionSubagentView[], b: readonly SessionSubagentView[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        item.sessionID === other.sessionID &&
        item.title === other.title &&
        item.description === other.description &&
        item.state === other.state
      );
    })
  );
}

function sessionIdentity(session: MountedSession): string {
  // 会话移动会保留 key 但更换 directory，RPC 仍按 directory 路由。
  return `${session.key}\n${session.directory}`;
}

function sessionStatus(session: MountedSession): string {
  try {
    return session.server.data.session.status(session.id);
  } catch {
    return "unknown";
  }
}

function readSessionState(
  session: MountedSession,
  ensureLoaded: boolean,
  signal: AbortSignal,
): Promise<SessionStateView> {
  return session.server.client
    .rpc(AcpRpc)
    .sessionState({ sessionID: session.id, ensureLoaded }, { location: { directory: session.directory }, signal });
}

async function refreshModeLabel(session: MountedSession, lifetime: AbortSignal): Promise<string | undefined> {
  try {
    const state = await retryUnavailable(
      () => readSessionState(session, false, AbortSignal.any([lifetime, AbortSignal.timeout(10_000)])),
      lifetime,
    );
    if (state.status !== "ok" && state.status !== "cached") return undefined;
    return modeName(state);
  } catch {
    return undefined;
  }
}

function SessionPillMenu(props: {
  ctx: GuiContext;
  hydrator: SessionHydrator;
  input: ComposerPillMenuProps;
  onMode: ModeLabels;
  subagents: () => readonly SessionSubagentView[] | undefined;
}) {
  const ctx = props.ctx;
  const [state, setState] = createSignal<SessionStateView>();
  const [failed, setFailed] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [reloading, setReloading] = createSignal(false);

  const lifetime = new AbortController();
  let generation = 0;
  onCleanup(() => lifetime.abort());

  const identity = createMemo(() => sessionIdentity(props.input.session));

  createEffect(() => {
    identity();
    void refresh(true);
  });

  async function refresh(ensureLoaded: boolean) {
    const session = props.input.session;
    const current = ++generation;
    setFailed(false);
    try {
      const view = await retryUnavailable(
        () =>
          readSessionState(
            session,
            ensureLoaded,
            AbortSignal.any([lifetime.signal, AbortSignal.timeout(STATE_TIMEOUT_MS)]),
          ),
        lifetime.signal,
      );
      if (current !== generation || lifetime.signal.aborted) return;
      setState(view);
      props.onMode(session.key, modeName(view));
    } catch {
      if (current !== generation || lifetime.signal.aborted) return;
      setState(undefined);
      setFailed(true);
    }
  }

  const options = () => (state()?.options ?? []).filter(isSessionOption);
  const subagents = () => props.subagents() ?? state()?.subagents ?? [];
  const agentName = () => state()?.agentName ?? state()?.agentID ?? ctx.t("pill.title");
  const running = () => sessionStatus(props.input.session) === "running";
  const reloadDisabled = () =>
    running() ||
    props.hydrator.hydrating(props.input.session.key) ||
    reloading() ||
    acpMetadataOf(props.input.session) === undefined;

  const optionLabel = (option: SessionOptionView) => (option.id === "__mode" ? ctx.t("pill.mode") : option.name);

  async function change(configID: string, value: string | boolean) {
    if (saving()) return;

    const session = props.input.session;
    setSaving(true);
    try {
      await waitForLocation(session.server, session.directory);
      const outcome = await session.server.client
        .rpc(AcpRpc)
        .setSessionOption({ sessionID: session.id, configID, value }, { location: { directory: session.directory } });
      if (outcome.status !== "ok") {
        ctx.toast.show({
          title: ctx.t("session.title"),
          description: ctx.t(`error.${outcome.status}`),
          variant: "error",
        });
      }
    } catch {
      ctx.toast.show({ title: ctx.t("session.title"), description: ctx.t("error.saveFailed"), variant: "error" });
    } finally {
      setSaving(false);
      await refresh(true);
    }
  }

  async function reload() {
    if (reloadDisabled()) return;

    setReloading(true);
    try {
      const result = await props.hydrator.reloadSession(props.input.session);
      if (result.ok) {
        props.input.close();
        ctx.toast.show({ title: ctx.t("pill.reloaded"), variant: "success" });
        return;
      }
      ctx.toast.show({
        title: ctx.t("pill.reloadFailed"),
        description: ctx.t(`sessions.error.${SESSION_ERRORS.has(result.code) ? result.code : "requestFailed"}`),
        variant: "error",
      });
    } finally {
      setReloading(false);
    }
  }

  return (
    <div class="acp-pill">
      <header class="acp-pill-header">
        <span class="acp-pill-agent" dir="auto" title={agentName()}>
          {agentName()}
        </span>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          icon="refresh"
          busy={reloading()}
          disabled={reloadDisabled()}
          onClick={() => void reload()}
        >
          {ctx.t("pill.reload")}
        </ctx.ui.Button>
      </header>
      <Show
        when={state()}
        fallback={
          <p class="acp-pill-message" role="status">
            <Show when={failed()} fallback={<ctx.ui.Loader size="small" />}>
              {ctx.t("pill.failed")}
            </Show>
          </p>
        }
      >
        {(view: () => SessionStateView) => (
          <Show
            when={view().status === "ok" || view().status === "cached"}
            fallback={
              <p class="acp-pill-message" role="status">
                {ctx.t(`pill.status.${view().status}`)}
              </p>
            }
          >
            <div class="acp-pill-options">
              <Show when={options().length > 0} fallback={<p class="acp-pill-message">{ctx.t("pill.noOptions")}</p>}>
                <For each={options()}>
                  {(option) => (
                    <div class="acp-pill-field">
                      <div class="acp-pill-copy">
                        <span class="acp-pill-label">{optionLabel(option)}</span>
                        <Show when={option.description}>
                          {(text: () => string) => <span class="acp-pill-description">{text()}</span>}
                        </Show>
                      </div>
                      <Show
                        when={option.type === "select"}
                        fallback={
                          <ctx.ui.Switch
                            checked={option.current === true}
                            disabled={saving()}
                            label={optionLabel(option)}
                            hideLabel
                            onChange={(checked) => void change(option.id, checked)}
                          />
                        }
                      >
                        <ctx.ui.Select
                          label={optionLabel(option)}
                          value={typeof option.current === "string" ? option.current : undefined}
                          options={(option.values ?? []).map((item) => ({ label: item.name, value: item.value }))}
                          disabled={saving()}
                          placement="bottom-end"
                          onChange={(value) => void change(option.id, value)}
                        />
                      </Show>
                    </div>
                  )}
                </For>
              </Show>
            </div>
            <Show when={subagents().length > 0}>
              <section class="acp-pill-section">
                <span class="acp-pill-section-title">{ctx.t("pill.subagentSection")}</span>
                <For each={subagents()}>
                  {(subagent) => (
                    <div class="acp-pill-subagent">
                      <div class="acp-pill-copy">
                        <span class="acp-pill-label">
                          {subagent.title ?? subagent.description ?? subagent.sessionID}
                        </span>
                        <Show when={subagent.title !== null && subagent.description !== null}>
                          <span class="acp-pill-description">{subagent.description}</span>
                        </Show>
                      </div>
                      <span class={`acp-pill-state acp-pill-state-${subagent.state}`}>
                        {ctx.t(`pill.subagent.${subagent.state}`)}
                      </span>
                    </div>
                  )}
                </For>
              </section>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
}
