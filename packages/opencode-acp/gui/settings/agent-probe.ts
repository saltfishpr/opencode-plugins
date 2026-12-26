import type { AgentView, ProbeAgentResult, SettingsView } from "../../src/rpc";
import { callAcpRpc } from "../rpc-client";

const MAX_CONCURRENT_PROBES = 3;

export type AgentProbeOkState = Extract<ProbeAgentResult, { status: "ok" }>;

export type AgentProbeUiState =
  { readonly status: "probing" } | AgentProbeOkState | { readonly status: "error"; readonly error: string };

interface ProbeEntry {
  readonly state: AgentProbeUiState;
  readonly fingerprint: string;
  readonly seq: number;
}

interface ProbeJob {
  readonly serverKey: string;
  readonly agent: AgentView;
  readonly refresh: boolean;
  readonly fingerprint: string;
  readonly seq: number;
}

function configFingerprint(agent: AgentView): string {
  return JSON.stringify([agent.command, agent.args, agent.envKeys]);
}

export function createAgentProbes(
  Server: ServerService,
  I18n: I18nService,
  isCurrentReadyServer: (serverKey: string) => boolean,
  notify: () => void,
) {
  const entries = new Map<string, ProbeEntry>();
  const queue: ProbeJob[] = [];
  let activeWorkers = 0;
  let runEpoch = 0;
  let seqGen = 0;

  function isJobCancelled(job: ProbeJob): boolean {
    const current = entries.get(job.agent.id);
    return current === undefined || current.seq !== job.seq || !isCurrentReadyServer(job.serverKey);
  }

  async function runWorker(workerEpoch: number): Promise<void> {
    try {
      while (workerEpoch === runEpoch && queue.length > 0) {
        const job = queue.shift();
        if (job === undefined || isJobCancelled(job)) continue;

        const isCancelled = () => workerEpoch !== runEpoch || isJobCancelled(job);
        const result = await callAcpRpc(
          Server,
          "probeAgent",
          { id: job.agent.id, refresh: job.refresh },
          { server: job.serverKey, isCancelled },
        );
        if (isCancelled()) continue;

        if (!result.ok) {
          const isTimeout = result.status === 408 || result.status === 504 || /timed?\s*out/i.test(result.message);
          entries.set(job.agent.id, {
            state: { status: "error", error: I18n.T(isTimeout ? "probe.timeout" : "probe.rpcFailed") },
            fingerprint: job.fingerprint,
            seq: job.seq,
          });
        } else if (result.output.status === "ok" || result.output.status === "error") {
          entries.set(job.agent.id, { state: result.output, fingerprint: job.fingerprint, seq: job.seq });
        } else {
          entries.delete(job.agent.id);
        }
        notify();
      }
    } finally {
      if (workerEpoch === runEpoch) {
        activeWorkers -= 1;
        drain();
      }
    }
  }

  function drain(): void {
    const epoch = runEpoch;
    while (activeWorkers < MAX_CONCURRENT_PROBES && queue.length > 0) {
      activeWorkers += 1;
      void runWorker(epoch);
    }
  }

  function startProbes(serverKey: string, agents: readonly AgentView[], refresh: boolean): boolean {
    if (!isCurrentReadyServer(serverKey)) return false;
    let queued = false;
    for (const agent of agents) {
      if (!agent.enabled) continue;
      const fingerprint = configFingerprint(agent);
      if (!refresh && entries.get(agent.id)?.fingerprint === fingerprint) continue;
      const seq = ++seqGen;
      entries.set(agent.id, { state: { status: "probing" }, fingerprint, seq });
      queue.push({ serverKey, agent, refresh, fingerprint, seq });
      queued = true;
    }
    if (!queued) return false;
    notify();
    drain();
    return true;
  }

  function sync(serverKey: string, current: SettingsView): void {
    if (!isCurrentReadyServer(serverKey)) return;
    const enabledIds = new Set(current.agents.filter((agent) => agent.enabled).map((agent) => agent.id));
    let removed = false;
    for (const agentId of entries.keys()) {
      if (!enabledIds.has(agentId)) {
        entries.delete(agentId);
        removed = true;
      }
    }
    if (!startProbes(serverKey, current.agents, false) && removed) notify();
  }

  return {
    get: (agentId: string) => entries.get(agentId)?.state,
    sync,
    probeOne: (serverKey: string, agent: AgentView, refresh: boolean) => {
      startProbes(serverKey, [agent], refresh);
    },
    probeAll: (serverKey: string, agents: readonly AgentView[]) => {
      startProbes(serverKey, agents, true);
    },
    invalidate: (agentId: string) => {
      entries.delete(agentId);
    },
    reset: () => {
      runEpoch += 1;
      activeWorkers = 0;
      seqGen += 1;
      queue.length = 0;
      entries.clear();
    },
  };
}
