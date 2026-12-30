import path from "node:path";
import type { Plugin, Skill } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { SessionContext } from "@opencode/plugin/promise/session";

import type { PstackCatalog } from "./catalog.js";
import { formatRoleTable, parseModelSpec, type AvailableModel } from "./config.js";
import { DelegateManager } from "./delegate.js";
import { logWarn } from "./log.js";
import { PstackRpc } from "./rpc.js";
import type { EffectiveConfig, PstackServer } from "./server.js";
import { registerPstackTools } from "./tools.js";

type PromptMention = { readonly start: number; readonly end: number; readonly text: string };

function remapMention(mention: PromptMention, rawText: string, finalText: string): PromptMention | undefined {
  if (finalText.slice(mention.start, mention.end) === mention.text) return mention;

  const shift = finalText.length - rawText.length;
  if (rawText.slice(mention.start, mention.end) === mention.text) {
    return { ...mention, start: mention.start + shift, end: mention.end + shift };
  }

  if (mention.text.length === 0) return undefined;

  const first = rawText.indexOf(mention.text);
  if (first === -1 || rawText.indexOf(mention.text, first + 1) !== -1) return undefined;

  const start = first + shift;
  return { ...mention, start, end: start + mention.text.length };
}

function remapPromptEntries<T extends { readonly mention?: PromptMention }>(
  entries: readonly T[] | undefined,
  rawText: string,
  finalText: string,
): T[] | undefined {
  if (entries === undefined) return undefined;

  return entries.map((entry) => {
    if (entry.mention === undefined) return entry;

    const mention = remapMention(entry.mention, rawText, finalText);
    if (mention !== undefined) return { ...entry, mention } as T;

    const { mention: _stale, ...rest } = entry;
    return rest as T;
  });
}

const PSTACK_AGENTS = new Set([
  "poteto",
  "poteto-agent",
  "comment-sicko",
  "ci-watcher",
  "thermo-nuclear-code-quality-review",
]);
const PSTACK_TOOL_NAMES = new Set(["pstack_delegate", "pstack_config", "pstack_sessions"]);
const PSTACK_RUNTIME_KEY = "pstack-runtime";
const PSTACK_MODELS_KEY = "pstack-models";
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 10_000;

function buildStaticRuntimeBlock(catalog: PstackCatalog): string {
  return [
    "<pstack-runtime>",
    `pstack_root: ${catalog.root}`,
    `upstream_version: ${catalog.upstreamVersion}`,
    `harness_doc: ${catalog.harnessDocPath}`,
    "",
    "OpenCode adapter summary (read harness_doc once for full details):",
    "- Task -> `pstack_delegate` (supports `role`, `model`, `agent`, `readonly`, `worktree`, `branch`, `session_id`, `files`, `background`). Never pass Cursor model slugs.",
    "- AskQuestion -> OpenCode built-in `question` tool.",
    "- Run another skill -> built-in `skill` tool or read `<pstack_root>/skills/<name>/SKILL.md`.",
    "- setup-pstack / pstack-models.mdc -> `pstack_config` tool (or Desktop Settings > pstack).",
    "- agent-transcripts -> `pstack_sessions`: `list` finds workspace sessions and direct child sessions with `parent_session_id`; `read` returns structured transcripts (omit `session_id` for the current session; page with `offset` / `max_messages`; bound output with `max_part_chars` / `max_chars`).",
    "- cursor-team-kit -> bundled under `<pstack_root>/cursor-team-kit`; its skills (deslop, control-cli, control-ui, verify-this, etc.) work via the skill tool or slash commands, and its agents (ci-watcher, thermo-nuclear-code-quality-review) work via `pstack_delegate`.",
    "- Cursor-only features (Cursor Automations, active Bugbot triggers, Cursor Cloud dashboard) -> output `Skipped in OpenCode: <step>. <reason>.` and continue.",
    '- Model configuration & unavailable-model warnings -> call `pstack_config({ action: "get" })` for live values (`pstack_delegate({ role })` also resolves roles dynamically and warns if a model is unavailable).',
    "</pstack-runtime>",
  ].join("\n");
}

const MODELS_BLOCK_HEADER = "<pstack-models>\nActive pstack model configuration:\n";

type ModelsSnapshot = {
  readonly block: string;
  readonly roleTable: string | undefined;
};

function extractRoleTableFromModelsBlock(block: string): string | undefined {
  if (!block.startsWith(MODELS_BLOCK_HEADER)) return undefined;
  const rest = block.slice(MODELS_BLOCK_HEADER.length);
  const warningIdx = rest.indexOf("\n\nWarning: unavailable configured models (");
  if (warningIdx !== -1) return rest.slice(0, warningIdx);
  const endIdx = rest.indexOf("\n</pstack-models>");
  if (endIdx !== -1) return rest.slice(0, endIdx);
  return undefined;
}

function buildModelsContextBlock(effective: EffectiveConfig, roleTable: string): string {
  const lines = ["<pstack-models>", "Active pstack model configuration:", roleTable];

  if (effective.unavailableModels.length > 0) {
    lines.push(
      "",
      `Warning: unavailable configured models (${effective.unavailableModels.join(", ")}). Run \`/setup-pstack\` or call \`pstack_config({ action: "list_models" })\` to update.`,
    );
  }

  lines.push("</pstack-models>");
  return lines.join("\n");
}

function buildPotetoPrimaryInstructions(catalog: PstackCatalog): string {
  const potetoSkillPath = path.join(catalog.root, "skills", "poteto-mode", "SKILL.md");
  return [
    `You are operating in persistent Poteto mode (pstack ${catalog.upstreamVersion}).`,
    `Before doing substantive work on your first turn in this session, read \`${potetoSkillPath}\` in full (including its inline Principles index) and \`${catalog.harnessDocPath}\` once for Cursor-to-OpenCode tool and model mappings.`,
    "Apply pstack's workflow discipline, principles, and concise unslopped style throughout the session.",
    "Use `pstack_delegate` for role/model/worktree/read-only subagent delegation, `pstack_config` for model settings, and `pstack_sessions` for workspace-scoped session transcripts and history.",
    "Read leaf `principle-*` skills on demand whenever you apply a principle.",
    "",
    buildStaticRuntimeBlock(catalog),
  ].join("\n");
}

function buildPotetoSubagentSystem(catalog: PstackCatalog): string {
  const potetoSkillPath = path.join(catalog.root, "skills", "poteto-mode", "SKILL.md");
  return [
    "# Poteto subagent",
    "",
    "You are operating as poteto-mode's delegate subagent in OpenCode.",
    "The parent session owns the playbook, task list, and delegation strategy. You execute your assigned task thoroughly and concisely.",
    `Before doing any work, read \`${potetoSkillPath}\` in full (including its inline Principles index) and \`${catalog.harnessDocPath}\` once for Cursor-to-OpenCode mappings.`,
    `Bundled pstack files live at \`${catalog.root}\`. Navigate to leaf \`principle-*\` skills under \`${path.join(catalog.root, "skills")}\` whenever you apply a principle.`,
    "",
    buildStaticRuntimeBlock(catalog),
  ].join("\n");
}

function buildCommentSickoSystem(catalog: PstackCatalog): string {
  const whySkillPath = path.join(catalog.root, "skills", "why", "SKILL.md");
  const base = catalog.agents.commentSicko.content;
  return [
    base,
    "",
    `OpenCode note: bundled pstack root is \`${catalog.root}\`; the **why** skill is at \`${whySkillPath}\`, and Cursor-to-OpenCode mappings are at \`${catalog.harnessDocPath}\`.`,
    "",
    buildStaticRuntimeBlock(catalog),
  ].join("\n");
}

function buildTeamKitAgentSystem(catalog: PstackCatalog, agent: PstackCatalog["agents"]["ciWatcher"]): string {
  return [
    agent.content,
    "",
    `OpenCode note: bundled cursor-team-kit files live at \`${catalog.teamKitRoot}\`; Cursor-to-OpenCode tool and model mappings are at \`${catalog.harnessDocPath}\`. Use OpenCode's native shell, read, grep, glob, and \`pstack_delegate\` tools; when an instruction names a Cursor Task subagent type, map it through the harness doc.`,
    "",
    buildStaticRuntimeBlock(catalog),
  ].join("\n");
}

function resolveAgentModelRef(
  spec: string,
  availableModels: readonly AvailableModel[],
): { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined {
  const parsed = parseModelSpec(spec);
  if (parsed === null || parsed === undefined) return undefined;
  const match = availableModels.find((m) => m.providerID === parsed.providerID && m.modelID === parsed.modelID);
  if (match === undefined) return undefined;
  const variant = parsed.variant !== undefined && match.variants.includes(parsed.variant) ? parsed.variant : undefined;
  return {
    providerID: match.providerID,
    id: match.modelID,
    ...(variant !== undefined ? { variant } : {}),
  };
}

function extractSkillId(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const id = (input as { readonly id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function systemHasInstructionKey(system: SessionContext["system"], entryKey: string): boolean {
  const target = `api/${entryKey}`;
  for (const part of system) {
    const metadata = part.metadata;
    if (typeof metadata !== "object" || metadata === null) continue;
    const experimental = (metadata as { readonly experimental?: unknown }).experimental;
    if (typeof experimental !== "object" || experimental === null) continue;
    const instructions = (experimental as { readonly instructions?: unknown }).instructions;
    if (!Array.isArray(instructions)) continue;
    for (const item of instructions) {
      if (typeof item === "object" && item !== null && (item as { readonly key?: unknown }).key === target) {
        return true;
      }
    }
  }
  return false;
}

function isOtherLocation(
  eventLocation: { readonly directory: string; readonly workspaceID?: string } | undefined,
  currentLocation: { readonly directory: string; readonly workspaceID?: string },
): boolean {
  if (eventLocation === undefined) return false;
  if (eventLocation.directory !== currentLocation.directory) return true;
  return (
    eventLocation.workspaceID !== undefined &&
    currentLocation.workspaceID !== undefined &&
    eventLocation.workspaceID !== currentLocation.workspaceID
  );
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function systemReferencesPstack(system: SessionContext["system"], catalog: PstackCatalog): boolean {
  return system.some((part) => part.text.includes(catalog.root));
}

function messagesReferencePstack(messages: SessionContext["messages"], catalog: PstackCatalog): boolean {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "tool-call") {
        if (PSTACK_TOOL_NAMES.has(part.name)) return true;
        if (part.name === "skill") {
          const id = extractSkillId(part.input);
          if (id !== undefined && catalog.skillIds.has(id)) return true;
        }
        continue;
      }
      if (part.type === "text") {
        const text = part.text;
        if (text.includes(catalog.root) || text.includes("<pstack-delegate")) return true;
        if (text.includes("<skill") || text.includes("skills/poteto-mode/SKILL.md")) {
          for (const id of catalog.skillIds) {
            if (text.includes(`"${id}"`) || text.includes(`/${id}/SKILL.md`) || text.includes(`name="${id}"`)) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

/** Manages all OpenCode registrations (skills, agents, commands, hooks, tools, RPC) for a single location. */
export class PstackLocation {
  private acquired = false;
  private disposed = false;
  private disposal?: Promise<void>;
  private latestConfig?: EffectiveConfig;
  private reloadGeneration = 0;
  private completedReloadGeneration = 0;
  private reloadPromise?: Promise<void>;
  private readonly delegateManager: DelegateManager;
  private readonly eventAbortController = new AbortController();
  private readonly activatedStaticSessions = new Set<string>();
  private readonly checkedInactiveSessions = new Set<string>();
  private readonly lastModelsBySession = new Map<string, ModelsSnapshot>();
  private readonly pendingModelsBlockBySession = new Map<string, string>();
  private readonly sessionEpochs = new Map<string, number>();
  private readonly inFlightStatic = new Map<string, Promise<void>>();
  private readonly inFlightModels = new Map<string, Promise<void>>();
  private staticRuntimeBlock = "";
  private skillRegistration?: Registration;
  private agentRegistration?: Registration;
  private commandRegistration?: Registration;
  private promptHookRegistration?: Registration;
  private toolAfterHookRegistration?: Registration;
  private contextHookRegistration?: Registration;
  private toolRegistration?: Registration;
  private rpcRegistration?: RpcRegistration<typeof PstackRpc>;
  private eventLoopPromise?: Promise<void>;
  private unsubscribeConfig?: () => void;

  constructor(
    private readonly server: PstackServer,
    private readonly ctx: Plugin.Context,
  ) {
    this.delegateManager = new DelegateManager(ctx, server);
  }

  static async open(server: PstackServer, ctx: Plugin.Context): Promise<PstackLocation> {
    const location = new PstackLocation(server, ctx);
    try {
      await location.start();
    } catch (error) {
      await location.dispose().catch((cleanupError: unknown) => {
        logWarn(`could not roll back pstack location: ${cleanupError}`);
      });
      throw error;
    }
    return location;
  }

  private async start(): Promise<void> {
    await this.server.acquire(this.ctx);
    this.acquired = true;

    const catalog = this.server.getCatalog();
    this.staticRuntimeBlock = buildStaticRuntimeBlock(catalog);
    this.latestConfig = await this.server.resolveEffectiveConfig(this.ctx).catch((error) => {
      logWarn(`could not resolve initial pstack config: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });

    this.unsubscribeConfig = this.server.onConfigChanged(() => {
      this.reloadGeneration += 1;
      void this.ensureAgentsReloaded();
    });

    this.skillRegistration = await this.ctx.skill.transform((editor) => {
      const skipped: string[] = [];
      for (const skill of catalog.skills) {
        const existing = editor.get(skill.id);
        if (existing !== undefined) {
          skipped.push(existing.path ? `${skill.id} (${existing.path})` : skill.id);
          continue;
        }
        editor.add({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          autoinvoke: skill.autoinvoke,
          path: skill.path,
          content: skill.content,
        } as Skill.Info);
      }
      if (skipped.length > 0) {
        logWarn(`skipped bundled skills already registered: ${skipped.join(", ")}`);
      }
    });

    this.agentRegistration = await this.ctx.agent.transform((editor) => {
      const effective = this.latestConfig;
      const potetoModel =
        effective !== undefined
          ? resolveAgentModelRef(effective.roles["feature, refactoring"], effective.availableModels)
          : undefined;
      const commentSickoModel =
        effective !== undefined
          ? resolveAgentModelRef(effective.roles["judgment and prose"], effective.availableModels)
          : undefined;
      const ciWatcherModel =
        effective !== undefined
          ? resolveAgentModelRef(effective.roles["swarm workers"], effective.availableModels)
          : undefined;
      const qualityReviewModel =
        effective !== undefined
          ? resolveAgentModelRef(effective.roles["judgment and prose"], effective.availableModels)
          : undefined;

      editor.update("poteto", (agent) => {
        agent.name = "Poteto" as typeof agent.name;
        agent.mode = "primary";
        agent.color = "#eab308";
        agent.description =
          "Persistent Poteto mode (pstack): concise responses, deliberate subagents, unslopped prose, simple code, and verified work.";
        agent.instructions = buildPotetoPrimaryInstructions(catalog);
      });

      editor.update("poteto-agent", (agent) => {
        agent.name = "Poteto Agent" as typeof agent.name;
        agent.mode = "subagent";
        agent.description =
          catalog.agents.potetoAgent.description ??
          "Delegate subagent for code-writing and helper tasks spawned during pstack workflows.";
        agent.system = buildPotetoSubagentSystem(catalog);
        agent.model = potetoModel as typeof agent.model;
      });

      editor.update("comment-sicko", (agent) => {
        agent.name = "Comment Sicko" as typeof agent.name;
        agent.mode = "subagent";
        agent.description =
          catalog.agents.commentSicko.description ??
          "A deranged comment-hater that savors deletion and condemns workaround code.";
        agent.system = buildCommentSickoSystem(catalog);
        agent.model = commentSickoModel as typeof agent.model;
      });

      editor.update("ci-watcher", (agent) => {
        agent.name = "CI Watcher" as typeof agent.name;
        agent.mode = "subagent";
        agent.description =
          catalog.agents.ciWatcher.description ??
          "Watch PR CI for the current branch and report pass/fail with relevant failure links.";
        agent.system = buildTeamKitAgentSystem(catalog, catalog.agents.ciWatcher);
        agent.model = ciWatcherModel as typeof agent.model;
      });

      editor.update("thermo-nuclear-code-quality-review", (agent) => {
        agent.name = "Thermo-Nuclear Code Quality Review" as typeof agent.name;
        agent.mode = "subagent";
        agent.description =
          catalog.agents.thermoNuclearCodeQualityReview.description ??
          "Thermo-nuclear code quality audit (maintainability, structure, 1k-line rule, spaghetti, code-judo).";
        agent.system = buildTeamKitAgentSystem(catalog, catalog.agents.thermoNuclearCodeQualityReview);
        agent.model = qualityReviewModel as typeof agent.model;
      });
    });

    this.commandRegistration = await this.ctx.command.transform((editor) => {
      for (const skill of catalog.workflowSkills) {
        editor.add({
          name: skill.id,
          description: skill.description,
          execute: async (invocation) => {
            const token = `/${skill.id}`;
            const rawText = invocation.prompt.text;
            const text = rawText.trim().length > 0 ? `${token} ${rawText}` : token;
            const prefixMention: PromptMention = { start: 0, end: token.length, text: token };
            const existingSkills = remapPromptEntries(invocation.prompt.skills, rawText, text) ?? [];
            const skillIndex = existingSkills.findIndex((entry) => entry.id === skill.id);
            const skills =
              skillIndex === -1
                ? [...existingSkills, { id: skill.id, mention: prefixMention }]
                : existingSkills.map((entry, index) =>
                    index === skillIndex && entry.mention === undefined ? { ...entry, mention: prefixMention } : entry,
                  );
            const files = remapPromptEntries(invocation.prompt.files, rawText, text);
            const agents = remapPromptEntries(invocation.prompt.agents, rawText, text);

            // The prompt hook activates from the attached skill.
            await this.ctx.session.prompt({
              ...invocation.prompt,
              ...(files !== undefined ? { files } : {}),
              ...(agents !== undefined ? { agents } : {}),
              sessionID: invocation.sessionID,
              text,
              skills,
              delivery: invocation.delivery,
            });
          },
        });
      }
    });

    this.promptHookRegistration = await this.ctx.session.hook("prompt", async (event) => {
      const hasPstackSkill = event.prompt.skills?.some((skill) => catalog.skillIds.has(skill.id)) ?? false;
      if (hasPstackSkill) {
        await this.ensureSessionActivated(event.sessionID);
        return;
      }

      if (this.activatedStaticSessions.has(event.sessionID) || this.lastModelsBySession.has(event.sessionID)) {
        await this.syncModelsEntry(event.sessionID);
        return;
      }

      if (this.checkedInactiveSessions.has(event.sessionID)) return;

      const epoch = this.sessionEpoch(event.sessionID);
      const [info, entries] = await Promise.all([
        this.ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined),
        this.ctx.session.instructions.entry.list({ sessionID: event.sessionID }).catch(() => undefined),
      ]);

      if (info?.agent !== undefined && PSTACK_AGENTS.has(info.agent)) {
        this.checkedInactiveSessions.delete(event.sessionID);
        await this.syncModelsEntry(event.sessionID);
        return;
      }

      const existingStatic = entries?.find((entry) => entry.key === PSTACK_RUNTIME_KEY);
      if (existingStatic === undefined) {
        if (
          !this.disposed &&
          this.sessionEpoch(event.sessionID) === epoch &&
          info !== undefined &&
          entries !== undefined &&
          !this.activatedStaticSessions.has(event.sessionID) &&
          !this.lastModelsBySession.has(event.sessionID) &&
          !this.inFlightStatic.has(event.sessionID) &&
          !this.inFlightModels.has(event.sessionID)
        ) {
          this.checkedInactiveSessions.add(event.sessionID);
        }
        return;
      }

      this.checkedInactiveSessions.delete(event.sessionID);
      const existingModels = entries?.find((entry) => entry.key === PSTACK_MODELS_KEY);
      if (typeof existingModels?.value === "string") {
        this.lastModelsBySession.set(event.sessionID, {
          block: existingModels.value,
          roleTable: extractRoleTableFromModelsBlock(existingModels.value),
        });
      }

      const tasks: Promise<void>[] = [this.syncModelsEntry(event.sessionID)];
      if (existingStatic.value === this.staticRuntimeBlock) {
        this.activatedStaticSessions.add(event.sessionID);
      } else {
        tasks.push(this.ensureStaticRuntimeEntry(event.sessionID));
      }
      await Promise.all(tasks);
    });

    this.toolAfterHookRegistration = await this.ctx.tool.hook("execute.after", async (event) => {
      const isPstackTool = PSTACK_TOOL_NAMES.has(event.tool);
      const skillId = event.tool === "skill" && event.status === "completed" ? extractSkillId(event.input) : undefined;
      const isPstackSkill = skillId !== undefined && catalog.skillIds.has(skillId);
      if (!isPstackTool && !isPstackSkill) return;

      await this.ensureSessionActivated(event.sessionID, event.agent);
    });

    // Read-only fallback for legacy or resumed sessions that reference pstack without persisted entries.
    this.contextHookRegistration = await this.ctx.session.hook("context", async (event) => {
      const isPstackAgent = PSTACK_AGENTS.has(event.agent);
      const isActive =
        isPstackAgent ||
        systemReferencesPstack(event.system, catalog) ||
        messagesReferencePstack(event.messages, catalog);

      if (!isActive) return;

      const missingStatic =
        !isPstackAgent &&
        !this.activatedStaticSessions.has(event.sessionID) &&
        !systemHasInstructionKey(event.system, PSTACK_RUNTIME_KEY);
      const missingModels =
        !this.lastModelsBySession.has(event.sessionID) && !systemHasInstructionKey(event.system, PSTACK_MODELS_KEY);

      if (!missingStatic && !missingModels) return;

      void this.ensureMissingEntries(event.sessionID, {
        includeStatic: missingStatic,
        includeModels: missingModels,
      });
    });

    this.toolRegistration = await registerPstackTools(this.ctx, {
      server: this.server,
      delegateManager: this.delegateManager,
      reloadAgents: () => this.ensureAgentsReloaded(),
    });

    this.rpcRegistration = await this.ctx.rpc.register(PstackRpc, {
      getSettings: () => this.server.getSettingsView(this.ctx),
      updateSettings: ({ revision, budget, roles }) => this.server.updateSettings(this.ctx, revision, budget, roles),
      resetSettings: ({ revision }) => this.server.resetSettings(this.ctx, revision),
    });

    this.eventLoopPromise = this.runEventLoop(this.eventAbortController.signal);
  }

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = INITIAL_RECONNECT_DELAY_MS;

    while (!signal.aborted) {
      try {
        const stream = this.ctx.event.subscribe({
          types: ["session.agent.selected", "session.deleted"],
          signal,
        });

        for await (const event of stream) {
          if (signal.aborted) return;
          backoffMs = INITIAL_RECONNECT_DELAY_MS;

          if (isOtherLocation(event.location, this.ctx.location)) continue;

          if (event.type === "session.deleted") {
            const id = event.data.sessionID;
            this.sessionEpochs.set(id, this.sessionEpoch(id) + 1);
            this.activatedStaticSessions.delete(id);
            this.checkedInactiveSessions.delete(id);
            this.lastModelsBySession.delete(id);
            this.pendingModelsBlockBySession.delete(id);
            this.inFlightStatic.delete(id);
            this.inFlightModels.delete(id);
            continue;
          }

          if (PSTACK_AGENTS.has(event.data.agent)) {
            this.checkedInactiveSessions.delete(event.data.sessionID);
            void this.syncModelsEntry(event.data.sessionID);
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        logWarn(
          `pstack host event stream disconnected; retrying in ${backoffMs}ms: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (signal.aborted) return;
      await waitAbortable(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  private sessionEpoch(sessionID: string): number {
    return this.sessionEpochs.get(sessionID) ?? 0;
  }

  private async ensureSessionActivated(sessionID: string, knownAgent?: string): Promise<void> {
    if (this.disposed) return;
    this.checkedInactiveSessions.delete(sessionID);
    let agent = knownAgent;
    if (agent === undefined) {
      const info = await this.ctx.session.get({ sessionID }).catch(() => undefined);
      agent = info?.agent;
    }
    if (agent !== undefined && PSTACK_AGENTS.has(agent)) {
      await this.syncModelsEntry(sessionID);
      return;
    }
    await Promise.all([this.ensureStaticRuntimeEntry(sessionID), this.syncModelsEntry(sessionID)]);
  }

  private async ensureMissingEntries(
    sessionID: string,
    options: { readonly includeStatic: boolean; readonly includeModels: boolean },
  ): Promise<void> {
    if (this.disposed) return;
    this.checkedInactiveSessions.delete(sessionID);
    const entries = await this.ctx.session.instructions.entry.list({ sessionID }).catch((error: unknown) => {
      logWarn(
        `could not list instruction entries for session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    });
    if (entries === undefined || this.disposed) return;

    const tasks: Promise<void>[] = [];
    if (options.includeStatic) {
      const existingStatic = entries.find((entry) => entry.key === PSTACK_RUNTIME_KEY);
      if (existingStatic?.value === this.staticRuntimeBlock) {
        this.activatedStaticSessions.add(sessionID);
      } else {
        tasks.push(this.ensureStaticRuntimeEntry(sessionID));
      }
    }
    if (options.includeModels) {
      const existingModels = entries.find((entry) => entry.key === PSTACK_MODELS_KEY);
      if (typeof existingModels?.value === "string") {
        this.lastModelsBySession.set(sessionID, {
          block: existingModels.value,
          roleTable: extractRoleTableFromModelsBlock(existingModels.value),
        });
      } else if (existingModels === undefined) {
        tasks.push(this.syncModelsEntry(sessionID));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private ensureStaticRuntimeEntry(sessionID: string): Promise<void> {
    if (this.disposed || this.activatedStaticSessions.has(sessionID)) return Promise.resolve();
    this.checkedInactiveSessions.delete(sessionID);
    const existing = this.inFlightStatic.get(sessionID);
    if (existing !== undefined) return existing;

    const epoch = this.sessionEpoch(sessionID);
    const run = this.ctx.session.instructions.entry
      .put({
        sessionID,
        key: PSTACK_RUNTIME_KEY,
        value: this.staticRuntimeBlock,
      })
      .then(() => {
        // Record only after the host write succeeds so transient failures retry on the next trigger.
        if (!this.disposed && this.sessionEpoch(sessionID) === epoch) {
          this.activatedStaticSessions.add(sessionID);
        }
      })
      .catch((error: unknown) => {
        logWarn(
          `could not write ${PSTACK_RUNTIME_KEY} instruction entry for session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        if (this.inFlightStatic.get(sessionID) === run) {
          this.inFlightStatic.delete(sessionID);
        }
      });

    this.inFlightStatic.set(sessionID, run);
    return run;
  }

  private syncModelsEntry(sessionID: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.checkedInactiveSessions.delete(sessionID);
    const epoch = this.sessionEpoch(sessionID);
    const previous = this.inFlightModels.get(sessionID);
    const run = (previous ?? Promise.resolve())
      .then(async () => {
        if (this.disposed || this.sessionEpoch(sessionID) !== epoch) return;
        const effective = await this.server.resolveEffectiveConfig(this.ctx);
        if (this.disposed || this.sessionEpoch(sessionID) !== epoch) return;
        if (effective.modelListFailed) return;

        this.latestConfig = effective;

        const last = this.lastModelsBySession.get(sessionID);
        if (last !== undefined && effective.availableModels.length === 0) {
          this.pendingModelsBlockBySession.delete(sessionID);
          return;
        }

        const roleTable = formatRoleTable(effective.budget, effective.roles);
        const nextBlock = buildModelsContextBlock(effective, roleTable);
        if (last !== undefined && last.block === nextBlock) {
          this.pendingModelsBlockBySession.delete(sessionID);
          return;
        }

        const onlyUnavailableChanged =
          last !== undefined && last.roleTable !== undefined && last.roleTable === roleTable;
        if (onlyUnavailableChanged && this.pendingModelsBlockBySession.get(sessionID) !== nextBlock) {
          this.pendingModelsBlockBySession.set(sessionID, nextBlock);
          return;
        }

        await this.ctx.session.instructions.entry.put({
          sessionID,
          key: PSTACK_MODELS_KEY,
          value: nextBlock,
        });
        if (!this.disposed && this.sessionEpoch(sessionID) === epoch) {
          this.lastModelsBySession.set(sessionID, { block: nextBlock, roleTable });
          this.pendingModelsBlockBySession.delete(sessionID);
        }
      })
      .catch((error: unknown) => {
        logWarn(
          `could not write ${PSTACK_MODELS_KEY} instruction entry for session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        if (this.inFlightModels.get(sessionID) === run) {
          this.inFlightModels.delete(sessionID);
        }
      });

    this.inFlightModels.set(sessionID, run);
    return run;
  }

  private ensureAgentsReloaded(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.reloadPromise !== undefined) return this.reloadPromise;
    if (this.completedReloadGeneration >= this.reloadGeneration && this.latestConfig !== undefined) {
      return Promise.resolve();
    }

    const run = this.runAgentReloadLoop().finally(() => {
      if (this.reloadPromise === run) {
        this.reloadPromise = undefined;
      }
    });

    this.reloadPromise = run;
    return run;
  }

  private async runAgentReloadLoop(): Promise<void> {
    try {
      while (
        !this.disposed &&
        (this.completedReloadGeneration < this.reloadGeneration || this.latestConfig === undefined)
      ) {
        const targetGeneration = this.reloadGeneration;
        this.latestConfig = await this.server.resolveEffectiveConfig(this.ctx);
        if (this.disposed) return;
        await this.ctx.agent.reload();
        this.completedReloadGeneration = targetGeneration;
      }
    } catch (error) {
      logWarn(
        `could not reload pstack agents after config change: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    this.disposed = true;
    let complete!: (result: Promise<void>) => void;
    this.disposal = new Promise((resolve) => {
      complete = resolve;
    });
    complete(this.disposeResources());
    return this.disposal;
  }

  private async disposeResources(): Promise<void> {
    const errors: unknown[] = [];
    const release = async (operation: () => void | Promise<void>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };

    this.eventAbortController.abort();
    await release(() => this.eventLoopPromise);
    await release(() => this.unsubscribeConfig?.());
    await release(() => this.delegateManager.dispose());
    await release(() => this.rpcRegistration?.dispose());
    await release(() => this.toolRegistration?.dispose());
    await release(() => this.toolAfterHookRegistration?.dispose());
    await release(() => this.promptHookRegistration?.dispose());
    await release(() => this.contextHookRegistration?.dispose());
    await release(() => this.commandRegistration?.dispose());
    await release(() => this.agentRegistration?.dispose());
    await release(() => this.skillRegistration?.dispose());
    this.activatedStaticSessions.clear();
    this.checkedInactiveSessions.clear();
    this.lastModelsBySession.clear();
    this.pendingModelsBlockBySession.clear();
    this.sessionEpochs.clear();
    this.inFlightStatic.clear();
    this.inFlightModels.clear();
    if (this.acquired) await release(() => this.server.release(this.ctx));

    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not dispose pstack location: ${errors.map(String).join(", ")}`);
    }
  }
}
