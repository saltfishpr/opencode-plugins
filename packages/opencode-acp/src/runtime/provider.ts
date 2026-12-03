import type { Plugin } from "@opencode/plugin";
import { PromptFiles } from "../projector/media.js";
import { firstUserText, hasAssistantHistory } from "./prompt-history.js";
import { readProviderPin } from "./session-binding.js";
import { createLanguageModel, type ProviderDeps, type TurnHooks } from "./turn.js";

const PACKAGE = "aisdk:acp";
const GENERATION = crypto.randomUUID();
const DEFAULT_CONTEXT = 200_000;
const DEFAULT_OUTPUT = 65_536;

export interface Disposable {
  dispose(): Promise<void>;
}

/** Registers one location's ACP provider, model list and request hooks. */
export async function registerProviders(
  ctx: Plugin.Context,
  deps: ProviderDeps,
  hooks: TurnHooks,
): Promise<Disposable[]> {
  const { server } = deps;
  const promptFiles = new PromptFiles();
  const registrations: Disposable[] = [];

  registrations.push(
    await ctx.provider.transform((editor) => {
      const enabled = new Set(server.config.agents.filter((agent) => agent.enabled).map((agent) => agent.id));

      for (const record of editor.list()) {
        if (record.provider.package === PACKAGE && !enabled.has(String(record.provider.id))) {
          editor.remove(record.provider.id);
        }
      }

      for (const agent of server.config.agents) {
        if (!agent.enabled) continue;
        const connection = deps.connection(agent.id);
        const catalog = connection?.catalog();
        if (connection === undefined || catalog === undefined) continue;
        if (editor.get(agent.id)?.provider.package !== PACKAGE) {
          // A non-ACP provider already owns this ID; settings rejects it, but a
          // config change can race discovery, so skip rather than overwrite.
          if (editor.get(agent.id) !== undefined) continue;
        }

        const capabilities = connection.capabilities;
        const input = [
          "text",
          ...(capabilities?.image === true ? ["image"] : []),
          ...(capabilities?.audio === true ? ["audio"] : []),
        ];
        const models = catalog.models.map((model) => ({
          id: model.id,
          modelID: model.id,
          providerID: agent.id,
          name: model.name,
          capabilities: { tools: true, input, output: ["text"] },
          variants: model.thoughts.map((thought) => ({ id: thought.value })),
          time: { released: 0 },
          cost: [],
          status: "active" as const,
          enabled: true,
          limit: {
            context: DEFAULT_CONTEXT,
            output: DEFAULT_OUTPUT,
          },
          settings: { acpGeneration: GENERATION },
        }));

        if (editor.get(agent.id) !== undefined) editor.remove(agent.id);
        editor.add({
          info: { id: agent.id, name: agent.name, activation: "enabled", package: PACKAGE } as never,
          models: models as never,
        });
      }
    }),
  );

  registrations.push(
    await ctx.aisdk.hook("sdk", (input) => {
      if (!server.isAcpProvider(input.model.providerID)) return;
      input.sdk = {
        languageModel: (id: string) =>
          createLanguageModel({
            ctx,
            deps,
            agentID: input.model.providerID,
            modelID: id,
            hooks,
            promptFiles,
          }),
      };
    }),
  );

  registrations.push(
    await ctx.aisdk.hook("language", (input) => {
      if (!server.isAcpProvider(input.model.providerID)) return;
      input.language = createLanguageModel({
        ctx,
        deps,
        agentID: input.model.providerID,
        modelID: String(input.model.modelID ?? input.model.id),
        hooks,
        promptFiles,
      });
    }),
  );

  registrations.push(
    await ctx.session.hook("prompt", (input) => {
      // Files are remembered for every provider; only ACP turns read them, and
      // the map is keyed by session so a native turn cannot leak into an ACP one.
      promptFiles.remember(input.sessionID, input.prompt.text ?? "", input.prompt.files);
    }),
  );

  registrations.push(
    await ctx.session.hook("context", async (input) => {
      if (!server.isAcpProvider(input.model.providerID)) return;

      // The agent owns its system prompt and tools. Never forward OpenCode's.
      input.system = [];
      input.tools = {};

      const pin = await readProviderPin(ctx, input.sessionID);
      if (pin !== undefined && pin !== input.model.providerID) {
        throw new Error("This conversation is pinned to another provider. Start a new conversation.");
      }
      if (pin === undefined && hasAssistantHistory(input.messages)) {
        throw new Error("This conversation already used another provider. Start a new conversation.");
      }
    }),
  );

  registrations.push(
    await ctx.session.hook("model.request", (input) => {
      if (!server.isAcpProvider(input.model.providerID)) return;
      input.headers["x-opencode-session-id"] = input.sessionID;
      input.headers["x-opencode-request-kind"] = input.kind;
      input.headers["x-opencode-variant"] = input.model.variant ?? "";
    }),
  );

  registrations.push(
    await ctx.session.hook("title", (input) => {
      if (!server.isAcpProvider(input.model.providerID)) return;
      input.result = firstUserText(input.messages) ?? "ACP conversation";
    }),
  );

  registrations.push(
    await ctx.session.hook("compaction", (input) => {
      if (!server.isAcpProvider(input.model.providerID)) return;
      input.result = {
        summary: "The ACP agent owns this conversation's context; no local summary was generated.",
      };
    }),
  );

  return registrations;
}
