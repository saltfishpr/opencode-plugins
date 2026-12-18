import { rpcProbeAgent } from "../rpc/client";
import type { AgentView, ProbeAgentResult, SettingsView } from "../types";

const MAX_CONCURRENT_PROBES = 3;

export type AgentProbeUiState =
  | { readonly status: "probing" }
  | Extract<ProbeAgentResult, { status: "ok" }>
  | { readonly status: "error"; readonly error: string };

function probeKey(serverKey: string, agentId: string): string {
  return `${serverKey}:${agentId}`;
}

function createProbeLimiter(limit: number) {
  let running = 0;
  const queue: Array<{ grant: () => void; reject: () => void; isCancelled: () => boolean }> = [];

  const release = () => {
    running = Math.max(0, running - 1);
    while (running < limit && queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) break;
      if (next.isCancelled()) {
        next.reject();
        continue;
      }
      running += 1;
      next.grant();
    }
  };

  const acquire = (isCancelled: () => boolean): Promise<() => void> => {
    if (isCancelled()) return Promise.reject(new Error("Cancelled"));
    if (running < limit) {
      running += 1;
      return Promise.resolve(release);
    }
    return new Promise<() => void>((resolve, reject) => {
      queue.push({
        grant: () => resolve(release),
        reject: () => reject(new Error("Cancelled")),
        isCancelled,
      });
    });
  };

  return { acquire };
}

export function createAgentProbes(
  Server: ServerService,
  I18n: I18nService,
  isCurrentReadyServer: (serverKey: string) => boolean,
  notify: () => void,
) {
  let probeSupported = true;
  const probes = new Map<string, AgentProbeUiState>();
  const activeProbeSeq = new Map<string, number>();
  const lastProbedConfig = new Map<string, string>();
  let probeLimiter = createProbeLimiter(MAX_CONCURRENT_PROBES);
  let probeSeq = 0;
  let lastProbedRevision: number | undefined;

  function cancelAll(): void {
    probeSeq += 1;
    activeProbeSeq.clear();
  }

  function reset(supported = true): void {
    probeSupported = supported;
    cancelAll();
    probeLimiter = createProbeLimiter(MAX_CONCURRENT_PROBES);
    probes.clear();
    lastProbedConfig.clear();
    lastProbedRevision = undefined;
  }

  function invalidate(serverKey: string, agentId: string): void {
    const key = probeKey(serverKey, agentId);
    activeProbeSeq.delete(key);
    lastProbedConfig.delete(key);
    probes.delete(key);
    lastProbedRevision = undefined;
  }

  async function probeOne(
    serverKey: string,
    { id, command, args, envKeys }: AgentView,
    refresh: boolean,
  ): Promise<void> {
    if (!probeSupported || !isCurrentReadyServer(serverKey)) return;

    const key = probeKey(serverKey, id);
    const configKey = JSON.stringify([command, args, envKeys]);
    const previous = probes.get(key);
    const mySeq = ++probeSeq;
    activeProbeSeq.set(key, mySeq);

    if (refresh || previous === undefined || previous.status === "error" || lastProbedConfig.get(key) !== configKey) {
      probes.set(key, { status: "probing" });
      notify();
    }

    const isCancelled = () => activeProbeSeq.get(key) !== mySeq || !isCurrentReadyServer(serverKey) || !probeSupported;

    let release: (() => void) | undefined;
    try {
      release = await probeLimiter.acquire(isCancelled);
      if (isCancelled()) return;

      const result = await rpcProbeAgent(Server, { id, refresh }, { server: serverKey, isCancelled });
      if (isCancelled()) return;

      if (!result.ok) {
        if (result.type === "rpc.method_not_found" || result.status === 404) {
          reset(false);
          notify();
          return;
        }
        const isTimeout = result.status === 408 || result.status === 504 || /timed?\s*out/i.test(result.message);
        probes.set(key, {
          status: "error",
          error: I18n.T(isTimeout ? "probe.timeout" : "probe.rpcFailed"),
        });
        notify();
        return;
      }

      lastProbedConfig.set(key, configKey);
      const outcome = result.output;
      switch (outcome.status) {
        case "ok":
        case "error":
          probes.set(key, outcome);
          break;
        case "disabled":
        case "notFound":
          probes.delete(key);
          lastProbedConfig.delete(key);
          break;
      }
      notify();
    } catch {
      // Cancelled while awaiting concurrency slot.
    } finally {
      release?.();
      if (activeProbeSeq.get(key) === mySeq) {
        activeProbeSeq.delete(key);
      }
    }
  }

  function needsProbe(revision: number): boolean {
    return probeSupported && lastProbedRevision !== revision;
  }

  function sync(serverKey: string, current: SettingsView): void {
    if (!needsProbe(current.revision)) return;
    lastProbedRevision = current.revision;

    const enabledAgents = new Map<string, AgentView>();
    for (const agent of current.agents) {
      if (agent.enabled) enabledAgents.set(probeKey(serverKey, agent.id), agent);
    }

    for (const key of probes.keys()) {
      if (!enabledAgents.has(key)) {
        activeProbeSeq.delete(key);
        lastProbedConfig.delete(key);
        probes.delete(key);
      }
    }

    for (const agent of enabledAgents.values()) void probeOne(serverKey, agent, false);
  }

  return {
    isSupported: () => probeSupported,
    get: (serverKey: string, agentId: string) => probes.get(probeKey(serverKey, agentId)),
    needsProbe,
    sync,
    probeOne,
    invalidate,
    reset,
    cancelAll,
  };
}
