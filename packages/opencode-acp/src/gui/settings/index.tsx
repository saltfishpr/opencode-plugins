import { usePlugin, type ServerRef } from "@opencode/plugin/gui";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createRenderEffect,
  createResource,
  createSignal,
  onCleanup,
  untrack,
  type JSX,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { LOG_LEVELS } from "../../log.js";
import {
  AcpRpc,
  PRESETS,
  type AgentInput,
  type AgentView,
  type MutationResult,
  type ProbeAgentResult,
  type SettingsView,
} from "../../rpc.js";
import { definition } from "../definition.js";
import { retryUnavailable } from "../shared/location.js";
import { ServerSwitcher } from "../shared/server-switcher.js";
import { AgentForm } from "./agent-form.js";
import { AgentRow, type AgentProbeUiState } from "./agent-row.js";
import { chooseServer, resolveServerID } from "./server-selection.js";

const MAX_CONCURRENT_PROBES = 3;
const RPC_PROBE_TIMEOUT_MS = 55_000;

type Connection = { id: string; client: ServerRef["client"] };
type LoadError = "unavailable" | "updatePlugin" | "loadFailed";
type LoadResult = { connection: Connection; settings: SettingsView } | { connection: Connection; error: LoadError };

function agentConfigKey(agent: AgentView): string {
  return JSON.stringify([agent.command, agent.args, agent.envKeys]);
}

function createProbeLimiter(limit: number) {
  let running = 0;
  const queue: Array<() => void> = [];

  const release = () => {
    running--;
    while (running < limit && queue.length > 0) {
      const next = queue.shift();
      if (next) {
        running++;
        next();
      }
    }
  };

  const acquire = (signal: AbortSignal): Promise<() => void> => {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (running < limit) {
      running++;
      return Promise.resolve(release);
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const idx = queue.indexOf(grant);
        if (idx !== -1) queue.splice(idx, 1);
        reject(signal.reason);
      };
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        resolve(release);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(grant);
    });
  };

  return { acquire };
}

function SettingsList(props: { children: JSX.Element }) {
  return (
    <div data-component="settings-list" data-variant="catalog" data-focus-scope>
      {props.children}
    </div>
  );
}

export function Settings() {
  const ctx = usePlugin<typeof definition>();
  const serverIDs = () => ctx.servers.list();
  const selectedID = createMemo(() => resolveServerID(ctx, serverIDs()));
  const selected = () => ctx.servers.get(selectedID() ?? "");
  // Keep the same object while the server and client are unchanged, so the resource below does not refetch on render.
  const connection = createMemo<Connection | undefined>((previous) => {
    const server = selected();
    if (!server?.connected || !server.compatible) return undefined;
    const client = server.client;
    return previous?.id === server.id && previous.client === client ? previous : { id: server.id, client };
  });
  const [resource, { refetch }] = createResource(
    () => connection() ?? false,
    async (target): Promise<LoadResult> => {
      try {
        const settings = await retryUnavailable(() =>
          target.client.rpc(AcpRpc).getSettings({}, { signal: AbortSignal.timeout(10_000) }),
        );
        return { connection: target, settings };
      } catch (error) {
        const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
        let loadError: LoadError = "loadFailed";
        if (type === "rpc.unavailable") loadError = "unavailable";
        else if (type === "rpc.method_not_found") loadError = "updatePlugin";
        return { connection: target, error: loadError };
      }
    },
  );
  // `latest` suspends the host's Suspense boundary before the first result, which blanks the settings screen on mount.
  // Read it only once the resource has resolved; polling keeps `refreshing`, so loaded content stays in place.
  // Drop a result whose connection is no longer selected, so switching servers never shows the previous one's settings.
  const result = () => {
    const state = resource.state;
    if (state !== "ready" && state !== "refreshing") return undefined;
    return resource.latest?.connection === connection() ? resource.latest : undefined;
  };
  const settings = () => {
    const current = result();
    return current && "settings" in current ? current.settings : undefined;
  };
  // Reconcile by id so the 5s poll updates rows in place instead of remounting them and dropping focus or open menus.
  const [agents, setAgents] = createStore<AgentView[]>([]);
  createRenderEffect(() => setAgents(reconcile([...(settings()?.agents ?? [])], { key: "id" })));

  createEffect(() => {
    if (connection() === undefined) return;
    const timer = setInterval(() => {
      if (!resource.loading) void refetch();
    }, 5000);
    onCleanup(() => clearInterval(timer));
  });

  const [probes, setProbes] = createStore<Record<string, AgentProbeUiState | undefined>>({});
  const [probeSupported, setProbeSupported] = createSignal(true);
  const activeProbes = new Map<string, { controller: AbortController; seq: number }>();
  const lastProbedConfig = new Map<string, string>();
  const probeLimiter = createProbeLimiter(MAX_CONCURRENT_PROBES);
  let probeSeq = 0;

  function abortAllProbes() {
    for (const entry of activeProbes.values()) entry.controller.abort();
    activeProbes.clear();
  }

  function resetProbes() {
    abortAllProbes();
    lastProbedConfig.clear();
    for (const key of untrack(() => Object.keys(probes))) setProbes(key, undefined);
  }

  createEffect(() => {
    connection();
    resetProbes();
    setProbeSupported(true);
    onCleanup(() => {
      abortAllProbes();
    });
  });

  const probeTrigger = createMemo(
    () => {
      const conn = connection();
      const current = settings();
      if (!conn || !current) return undefined;
      return { connection: conn, revision: current.revision };
    },
    undefined,
    { equals: (a, b) => a?.connection === b?.connection && a?.revision === b?.revision },
  );

  async function probeOne(
    id: string,
    refresh: boolean,
    options?: { showProbing?: boolean; targetConn?: Connection; configKey?: string },
  ) {
    const targetConn = options?.targetConn ?? connection();
    if (!targetConn || !probeSupported()) return;

    activeProbes.get(id)?.controller.abort();
    const agentController = new AbortController();
    const mySeq = ++probeSeq;
    activeProbes.set(id, { controller: agentController, seq: mySeq });

    if (refresh || options?.showProbing) {
      setProbes(id, { status: "probing" });
    }

    let release: (() => void) | undefined;
    try {
      release = await probeLimiter.acquire(agentController.signal);
      if (agentController.signal.aborted) return;

      const timeoutSignal = AbortSignal.timeout(RPC_PROBE_TIMEOUT_MS);
      const signal = AbortSignal.any([agentController.signal, timeoutSignal]);

      let outcome: ProbeAgentResult;
      try {
        outcome = await retryUnavailable(
          () => targetConn.client.rpc(AcpRpc).probeAgent({ id, refresh }, { signal }),
          signal,
        );
      } catch (error) {
        if (agentController.signal.aborted || activeProbes.get(id)?.seq !== mySeq || connection() !== targetConn) {
          return;
        }
        const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
        if (type === "rpc.method_not_found") {
          setProbeSupported(false);
          resetProbes();
          return;
        }
        const isTimeout = timeoutSignal.aborted || (error instanceof Error && error.name === "TimeoutError");
        setProbes(id, {
          status: "error",
          error: ctx.t(isTimeout ? "probe.timeout" : "probe.rpcFailed"),
        });
        return;
      }

      if (agentController.signal.aborted || activeProbes.get(id)?.seq !== mySeq || connection() !== targetConn) {
        return;
      }

      const configKey =
        options?.configKey ??
        (() => {
          const current = untrack(() => settings()?.agents.find((agent) => agent.id === id));
          return current ? agentConfigKey(current) : undefined;
        })();
      if (configKey !== undefined) lastProbedConfig.set(id, configKey);

      switch (outcome.status) {
        case "ok":
          setProbes(id, {
            status: "ok",
            probedAt: outcome.probedAt,
            models: outcome.models,
            defaultModel: outcome.defaultModel,
            agentInfo: outcome.agentInfo,
          });
          break;
        case "error":
          setProbes(id, {
            status: "error",
            error: outcome.error,
            probedAt: outcome.probedAt,
          });
          break;
        case "disabled":
        case "notFound":
          setProbes(id, undefined);
          lastProbedConfig.delete(id);
          break;
      }
    } catch {
      // Aborted while waiting for a concurrency slot.
    } finally {
      release?.();
      if (activeProbes.get(id)?.seq === mySeq) {
        activeProbes.delete(id);
      }
    }
  }

  createEffect(() => {
    const trigger = probeTrigger();
    if (!trigger || !probeSupported()) return;

    const currentAgents = untrack(() => settings()?.agents ?? []);
    const enabledAgents = new Map<string, AgentView>();
    for (const agent of currentAgents) {
      if (agent.enabled) enabledAgents.set(agent.id, agent);
    }

    for (const id of untrack(() => Object.keys(probes))) {
      if (!enabledAgents.has(id)) {
        activeProbes.get(id)?.controller.abort();
        activeProbes.delete(id);
        lastProbedConfig.delete(id);
        setProbes(id, undefined);
      }
    }

    for (const agent of enabledAgents.values()) {
      const existing = untrack(() => probes[agent.id]);
      const configKey = agentConfigKey(agent);
      const prevConfig = lastProbedConfig.get(agent.id);
      const showProbing = existing === undefined || existing.status === "error" || prevConfig !== configKey;
      void probeOne(agent.id, false, {
        showProbing,
        targetConn: trigger.connection,
        configKey,
      });
    }
  });

  const hasEnabledAgents = () => agents.some((agent) => agent.enabled);
  const allEnabledProbing = () => {
    const enabled = agents.filter((agent) => agent.enabled);
    return enabled.length > 0 && enabled.every((agent) => probes[agent.id]?.status === "probing");
  };

  function reprobeAll() {
    const conn = connection();
    if (!conn || !probeSupported()) return;
    for (const agent of agents) {
      if (agent.enabled) {
        void probeOne(agent.id, true, { targetConn: conn, configKey: agentConfigKey(agent) });
      }
    }
  }

  const [pending, setPending] = createSignal<string>();
  const [actionError, setActionError] = createSignal<{ id: string; text: string }>();
  const serverLabel = (server: ServerRef) => (server.local ? `${server.name} · ${ctx.t("thisComputer")}` : server.name);
  const statusMessage = () => {
    const server = selected();
    if (server === undefined) return serverIDs().length === 0 ? undefined : ctx.t("offline");
    if (!server.compatible) return ctx.t("incompatible");
    if (!server.connected) return ctx.t("offline");
    const current = result();
    return current && "error" in current ? ctx.t(current.error) : undefined;
  };

  function rpcFor(id: string) {
    const server = ctx.servers.get(id);
    if (!server?.connected || !server.compatible) return;
    return server.client.rpc(AcpRpc);
  }

  async function run(
    id: string,
    request: (rpc: NonNullable<ReturnType<typeof rpcFor>>) => Promise<MutationResult>,
  ): Promise<MutationResult> {
    const rpc = rpcFor(id);
    if (rpc === undefined) return { status: "saveFailed" };
    try {
      return await request(rpc);
    } catch {
      return { status: "saveFailed" };
    } finally {
      if (selectedID() === id) await refetch();
    }
  }

  async function act(id: string, request: Parameters<typeof run>[1]) {
    if (pending() !== undefined) return;
    setPending(id);
    setActionError(undefined);
    try {
      const outcome = await run(id, request);
      if (outcome.status !== "ok")
        setActionError({
          id,
          text: outcome.status === "conflict" ? ctx.t("changed") : ctx.t(`error.${outcome.status}`),
        });
    } finally {
      setPending(undefined);
    }
  }

  function openForm(server: ServerRef, revision: number, preset?: AgentInput, agent?: AgentView) {
    const id = server.id;
    if (selectedID() !== id || pending() !== undefined) return;
    ctx.dialogs.open((dialog) => (
      <AgentForm
        preset={preset}
        agent={agent}
        close={dialog.close}
        save={(input) =>
          run(id, async (rpc) => {
            const outcome = await rpc.saveAgent({ revision, create: agent === undefined, agent: input });
            if (outcome.status === "ok") {
              lastProbedConfig.delete(input.id);
              setProbes(input.id, undefined);
            }
            return outcome;
          })
        }
      />
    ));
  }

  async function removeAgent(server: ServerRef, agent: AgentView, revision: number) {
    const confirmed = await ctx.dialogs.confirm({
      title: ctx.t("removeTitle", { name: agent.name, server: serverLabel(server) }),
      description: ctx.t("removeDescription"),
      confirm: ctx.t("remove"),
      cancel: ctx.t("cancel"),
      danger: true,
    });
    if (confirmed) void act(server.id, (rpc) => rpc.removeAgent({ revision, id: agent.id }));
  }

  return (
    <ctx.ui.SettingsLayout
      title={ctx.t("title")}
      description={ctx.t("description")}
      actions={
        <Show when={serverIDs().length > 1}>
          <ServerSwitcher
            ids={serverIDs()}
            selected={selectedID()}
            onSelect={(id) => {
              chooseServer(ctx, id);
              setActionError(undefined);
            }}
          />
        </Show>
      }
    >
      <section class="settings-section acp-agents" aria-label={ctx.t("agents")}>
        <div class="acp-agents-heading">
          <h3 class="settings-section-title">{ctx.t("agents")}</h3>
          <div class="acp-agents-heading-actions">
            <Show when={probeSupported()}>
              <ctx.ui.Button
                variant="ghost-muted"
                size="small"
                icon="refresh"
                disabled={
                  settings() === undefined || !hasEnabledAgents() || pending() !== undefined || allEnabledProbing()
                }
                onClick={() => reprobeAll()}
              >
                {ctx.t("probe.recheckAll")}
              </ctx.ui.Button>
            </Show>
            <ctx.ui.Menu
              trigger="button"
              icon="plus"
              label={ctx.t("add")}
              disabled={settings() === undefined || pending() !== undefined}
              items={[
                ...PRESETS.map((preset) => {
                  const added = settings()?.agents.some(({ id }) => id === preset.id) === true;
                  return {
                    label: added ? `${preset.name} · ${ctx.t("added")}` : preset.name,
                    disabled: added,
                    onSelect() {
                      const server = selected();
                      const current = settings();
                      if (server !== undefined && current !== undefined) openForm(server, current.revision, preset);
                    },
                  };
                }),
                { type: "separator" },
                {
                  label: ctx.t("custom"),
                  onSelect() {
                    const server = selected();
                    const current = settings();
                    if (server !== undefined && current !== undefined) openForm(server, current.revision);
                  },
                },
              ]}
            />
          </div>
        </div>
        <SettingsList>
          <Show
            when={settings()}
            fallback={
              <div class="acp-agents-message" role="status">
                <Show
                  when={statusMessage()}
                  fallback={
                    <>
                      <ctx.ui.Loader size="small" />
                      {ctx.t("loading")}
                    </>
                  }
                >
                  {(text: () => string) => <span>{text()}</span>}
                </Show>
              </div>
            }
          >
            {(current: () => SettingsView) => (
              <For each={agents} fallback={<div class="acp-agents-message">{ctx.t("empty")}</div>}>
                {(agent) => (
                  <AgentRow
                    agent={agent}
                    pending={pending() !== undefined}
                    probe={probes[agent.id]}
                    probeSupported={probeSupported()}
                    onEdit={() => {
                      const server = selected();
                      if (server !== undefined)
                        openForm(server, current().revision, undefined, {
                          ...agent,
                          args: [...agent.args],
                          envKeys: [...agent.envKeys],
                        });
                    }}
                    onToggle={() => {
                      const id = selectedID();
                      if (id !== undefined)
                        void act(id, (rpc) =>
                          rpc.setEnabled({ revision: current().revision, id: agent.id, enabled: !agent.enabled }),
                        );
                    }}
                    onRemove={() => {
                      const server = selected();
                      if (server !== undefined) void removeAgent(server, agent, current().revision);
                    }}
                    onReprobe={() => void probeOne(agent.id, true)}
                  />
                )}
              </For>
            )}
          </Show>
        </SettingsList>
        <Show when={actionError()?.id === selectedID() ? actionError()?.text : undefined}>
          {(text: () => string) => (
            <span class="acp-error" role="alert">
              {text()}
            </span>
          )}
        </Show>
      </section>
      <ctx.ui.SettingsSection>
        <ctx.ui.SettingsRow id="acp-log" title={ctx.t("logLevel")}>
          <ctx.ui.Select
            label={ctx.t("logLevel")}
            value={settings()?.logLevel}
            options={LOG_LEVELS.map((level) => ({ label: ctx.t(`logLevel.${level}`), value: level }))}
            placeholder="…"
            disabled={settings() === undefined || pending() !== undefined}
            onChange={(logLevel) => {
              const id = selectedID();
              const current = settings();
              if (id !== undefined && current !== undefined)
                void act(id, (rpc) => rpc.setLogLevel({ revision: current.revision, logLevel }));
            }}
          />
        </ctx.ui.SettingsRow>
      </ctx.ui.SettingsSection>
    </ctx.ui.SettingsLayout>
  );
}
