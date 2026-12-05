import { randomUUID } from "node:crypto";
import type { Model, Plugin, Provider } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { AgentConfig } from "../config.js";
import type { ElicitationBroker } from "../interaction/elicitation.js";
import type { PermissionBroker } from "../interaction/permission.js";
import type { AcpLocation } from "../location.js";
import { logWarn } from "../log.js";
import type { AgentRegistry } from "../agent/registry.js";
import type { ReverseRequestDispatcher } from "../interaction/reverse-requests.js";
import { agentIDFromProvider, isAcpProviderID, providerIDFor } from "./binding.js";
import { AcpLanguageModel } from "./model.js";

const RELOAD_DEBOUNCE_MS = 50;
const DEFAULT_CONTEXT_LIMIT = 1_000_000;
const DEFAULT_OUTPUT_LIMIT = 128_000;

export interface ProviderBridgeDeps {
  readonly ctx: Plugin.Context;
  readonly directory: string;
  readonly agents: () => readonly AgentConfig[];
  readonly registry: AgentRegistry;
  readonly dispatcher: ReverseRequestDispatcher;
  readonly permission: PermissionBroker;
  readonly elicitation: ElicitationBroker;
  readonly trackSession: AcpLocation["trackSession"];
}

/**
 * Exposes each enabled ACP agent as its own OpenCode provider (`acp-<agentID>`)
 * and binds its models to `AcpLanguageModel` via AI SDK hooks.
 */
export class ProviderBridge {
  private readonly bridgeGeneration = randomUUID();
  private readonly settlingPrompts = new Map<string, Promise<void>>();
  private readonly registrations: Registration[] = [];
  private unsubscribe?: () => void;
  private reloadTimer?: ReturnType<typeof setTimeout>;
  private reloadInFlight?: Promise<void>;
  private reloadPending = false;
  private started = false;
  private disposed = false;

  constructor(private readonly deps: ProviderBridgeDeps) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.disposed = false;

    try {
      this.registrations.push(
        await this.deps.ctx.provider.transform((editor) => {
          for (const agent of this.deps.agents()) {
            if (!agent.enabled) continue;
            const catalog = this.deps.registry.connection(agent.id)?.catalog(this.deps.directory);
            if (catalog === undefined || catalog.models.length === 0) continue;

            const providerID = providerIDFor(agent.id) as Provider.ID;
            const pkg = `aisdk:${providerID}`;
            const info: Provider.Info = {
              id: providerID,
              name: agent.name,
              activation: "enabled",
              package: pkg,
            };
            const models: Model.Info[] = catalog.models.map((model) => ({
              id: model.id as Model.ID,
              modelID: model.id as Model.ID,
              providerID,
              name: model.name,
              package: pkg,
              capabilities: {
                tools: true,
                input: catalog.supportsImageInput === true ? ["text", "image"] : ["text"],
                output: ["text"],
              },
              variants: model.thoughts.map((thought) => ({
                id: thought.value as Model.VariantID,
              })),
              time: { released: 0 },
              cost: [],
              status: "active",
              enabled: true,
              limit: {
                context: DEFAULT_CONTEXT_LIMIT,
                output: DEFAULT_OUTPUT_LIMIT,
              },
              settings: {
                acpBridgeGeneration: this.bridgeGeneration,
              },
            }));

            editor.add({ info, models });
          }
        }),
      );

      this.registrations.push(
        await this.deps.ctx.aisdk.hook("sdk", (event) => {
          if (isAcpProviderID(event.model.providerID)) event.sdk = {};
        }),
      );

      this.registrations.push(
        await this.deps.ctx.aisdk.hook("language", (event) => {
          if (!isAcpProviderID(event.model.providerID)) return;
          const agentID = agentIDFromProvider(event.model.providerID);
          if (agentID === undefined) return;
          event.language = new AcpLanguageModel({
            ctx: this.deps.ctx,
            providerID: event.model.providerID,
            agentID,
            modelID: event.model.id,
            agents: this.deps.agents,
            registry: this.deps.registry,
            dispatcher: this.deps.dispatcher,
            permission: this.deps.permission,
            elicitation: this.deps.elicitation,
            trackSession: this.deps.trackSession,
            settlingPrompts: this.settlingPrompts,
          });
        }),
      );

      this.unsubscribe = this.deps.registry.subscribe(() => this.scheduleReload());

      for (const agent of this.deps.agents()) {
        if (!agent.enabled) continue;
        this.deps.registry.refresh(agent, this.deps.directory);
      }
    } catch (error) {
      await this.dispose().catch((cleanupError: unknown) => {
        logWarn("acp", `could not roll back ACP providers: ${messageOf(cleanupError)}`);
      });
      throw error;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.reloadPending = false;

    if (this.reloadTimer !== undefined) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }

    this.unsubscribe?.();
    this.unsubscribe = undefined;

    let firstError: unknown;
    while (this.registrations.length > 0) {
      const registration = this.registrations.pop()!;
      try {
        await registration.dispose();
      } catch (error) {
        firstError ??= error;
      }
    }

    if (firstError !== undefined) throw firstError;
  }

  private scheduleReload(): void {
    if (this.disposed) return;
    if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      void this.runReload();
    }, RELOAD_DEBOUNCE_MS);
    this.reloadTimer.unref?.();
  }

  private runReload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.reloadInFlight !== undefined) {
      this.reloadPending = true;
      return this.reloadInFlight;
    }

    const run = (async () => {
      try {
        do {
          this.reloadPending = false;
          if (this.disposed) return;
          await this.deps.ctx.provider.reload();
        } while (this.reloadPending && !this.disposed);
      } catch (error) {
        logWarn("acp", `could not reload ACP providers: ${messageOf(error)}`);
      } finally {
        this.reloadInFlight = undefined;
      }
    })();

    this.reloadInFlight = run;
    return run;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
