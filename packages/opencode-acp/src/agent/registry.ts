import type { AgentConfig } from "../config.js";
import { AgentConnection } from "./connection.js";
import type { ReverseRequestDispatcher } from "../interaction/reverse-requests.js";

/** Server-scoped agent processes, keyed by configured agent ID. */
export class AgentRegistry {
  private readonly connections = new Map<string, AgentConnection>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly dispatcher: ReverseRequestDispatcher) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reconcile(agents: readonly AgentConfig[]): void {
    const configured = new Map(agents.map((agent) => [agent.id, agent]));

    for (const [id, connection] of [...this.connections]) {
      const next = configured.get(id);
      if (next === undefined || !next.enabled) {
        connection.setConfig(undefined);
        // A draining connection stays addressable so re-enabling the same ID
        // resumes it instead of starting a second process for the running tasks.
        if (connection.active === 0) this.connections.delete(id);
        continue;
      }
      connection.setConfig(next);
    }

    for (const agent of agents) {
      if (!agent.enabled) continue;
      const existing = this.connections.get(agent.id);
      if (existing !== undefined) {
        existing.setConfig(agent);
        continue;
      }
      this.connections.set(
        agent.id,
        new AgentConnection(agent, {
          dispatcher: this.dispatcher,
          onCatalogChanged: () => this.notify(),
        }),
      );
    }

    this.notify();
  }

  connection(agentID: string): AgentConnection | undefined {
    return this.connections.get(agentID);
  }

  /** Starts a catalog probe without making the settings read wait for it. */
  refresh(agent: AgentConfig, directory: string, force = false): void {
    const connection = this.connections.get(agent.id);
    if (connection === undefined || !connection.available) return;
    void (force ? connection.refreshCatalog(directory) : connection.ensureCatalog(directory)).catch(() => {});
  }

  dispose(): void {
    for (const connection of this.connections.values()) connection.close();
    this.connections.clear();
    this.listeners.clear();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Subscriber errors must not prevent other listeners from observing changes.
      }
    }
  }
}
