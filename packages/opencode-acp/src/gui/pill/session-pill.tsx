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
import { isAcpSession } from "../shared/session.js";

const STATE_TIMEOUT_MS = 60_000;

const SUBAGENT_REFRESH_MS = 2_000;

/** What the pill's label names about a session: the agent and its current mode. */
interface SessionInfo {
  readonly agent?: string;
  readonly mode?: string;
}

export function createSessionPill(ctx: GuiContext, hydrator: SessionHydrator): ComposerPill {
  const [infos, setInfos] = createSignal<Record<string, SessionInfo>>({});
  const [subagents, setSubagents] = createSignal<Record<string, readonly SessionSubagentView[]>>({});
  const lifetime = new AbortController();
  onCleanup(() => {
    lifetime.abort();
    setSubagents({});
  });

  const updateSubagents = (key: string, value: readonly SessionSubagentView[] | undefined) => {
    setSubagents((current) => updateRecord(current, key, value, sameSubagents));
  };

  const updateInfo = (key: string, value: SessionInfo) => {
    setInfos((current) => {
      const previous = current[key];
      const next: SessionInfo = {
        agent: value.agent ?? previous?.agent,
        mode: value.mode ?? previous?.mode,
      };
      if (previous !== undefined && previous.agent === next.agent && previous.mode === next.mode) return current;
      if (next.agent === undefined && next.mode === undefined) return current;
      return { ...current, [key]: next };
    });
  };

  // A mode the agent switched on its own shows on the pill as soon as the
  // session is routed, without starting the agent.
  createEffect(
    on(
      () => ctx.sessions.current(),
      (session) => {
        if (session === undefined || !isAcpSession(session)) return;
        void readInfo(session, lifetime.signal).then((info) => {
          if (info !== undefined) updateInfo(session.key, info);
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
        void readInfo(session, lifetime.signal).then((info) => {
          if (info !== undefined) updateInfo(session.key, info);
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
              updateInfo(target.key, { agent: view.agentName ?? view.agentID, mode: modeName(view) });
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

      const info = infos()[input.session.key];
      const base =
        [info?.agent, info?.mode].filter((part): part is string => part !== undefined && part.length > 0).join(" · ") ||
        ctx.t("pill.title");
      const list = subagents()[input.session.key];
      const active = list?.filter((item) => item.state === "running" || item.state === "requires_action").length ?? 0;
      const label = active === 0 ? base : `${base} · ${ctx.plural("pill.subagents", active)}`;
      return {
        label,
        icon: "sliders",
        tone: list?.some((item) => item.state === "requires_action") ? "warning" : undefined,
      };
    },
    menu(input: ComposerPillMenuProps) {
      return (
        <SessionPillMenu ctx={ctx} input={input} onInfo={updateInfo} subagents={() => subagents()[input.session.key]} />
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

async function readInfo(session: MountedSession, lifetime: AbortSignal): Promise<SessionInfo | undefined> {
  try {
    const state = await retryUnavailable(
      () => readSessionState(session, false, AbortSignal.any([lifetime, AbortSignal.timeout(10_000)])),
      lifetime,
    );
    if (state.status !== "ok" && state.status !== "cached") return undefined;
    return { agent: state.agentName ?? state.agentID, mode: modeName(state) };
  } catch {
    return undefined;
  }
}

function SessionPillMenu(props: {
  ctx: GuiContext;
  input: ComposerPillMenuProps;
  onInfo: (key: string, info: SessionInfo) => void;
  subagents: () => readonly SessionSubagentView[] | undefined;
}) {
  const ctx = props.ctx;
  const [state, setState] = createSignal<SessionStateView>();
  const [failed, setFailed] = createSignal(false);
  const [saving, setSaving] = createSignal(false);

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
      props.onInfo(session.key, { agent: view.agentName ?? view.agentID, mode: modeName(view) });
    } catch {
      if (current !== generation || lifetime.signal.aborted) return;
      setState(undefined);
      setFailed(true);
    }
  }

  const options = () => (state()?.options ?? []).filter(isSessionOption);
  const subagents = () => props.subagents() ?? state()?.subagents ?? [];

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

  return (
    <div class="acp-pill">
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
              <>
                <div class="acp-pill-divider" aria-hidden="true" />
                <section class="acp-pill-section">
                  <span class="acp-pill-section-title">{ctx.t("pill.subagentSection")}</span>
                  <For each={subagents()}>
                    {(subagent) => (
                      <div class="acp-pill-subagent">
                        <div class="acp-pill-copy">
                          <span class="acp-pill-label" dir="auto">
                            {subagent.title ?? subagent.description ?? subagent.sessionID}
                          </span>
                          <Show when={subagent.title !== null && subagent.description !== null}>
                            <span class="acp-pill-description" dir="auto">
                              {subagent.description}
                            </span>
                          </Show>
                        </div>
                        <span class={`acp-pill-state acp-pill-state-${subagent.state}`}>
                          {ctx.t(`pill.subagent.${subagent.state}`)}
                        </span>
                      </div>
                    )}
                  </For>
                </section>
              </>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
}
