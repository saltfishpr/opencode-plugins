import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { SessionContext } from "@opencode/plugin/promise/session";

import type { PstackCatalog } from "./catalog.js";
import { formatRoleTable, INHERIT_PARENT, parseModelSpec, type AvailableModel, type RoleConfig } from "./config.js";
import { DelegateManager } from "./delegate.js";
import { logWarn } from "./log.js";
import { PstackRpc } from "./rpc.js";
import type { EffectiveConfig, PstackServer } from "./server.js";
import { registerPstackTools } from "./tools.js";

export const POTETO_MODE_INSTRUCTION_KEY = "pstack/poteto-mode";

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
const PSTACK_TOOL_NAMES = ["pstack_delegate", "pstack_config", "pstack_sessions"];

function buildPotetoPrimaryInstructions(catalog: PstackCatalog): string {
  const potetoSkillPath = path.join(catalog.root, "skills", "poteto-mode", "SKILL.md");
  return [
    `You are operating in persistent Poteto mode (pstack ${catalog.upstreamVersion}).`,
    `Before doing substantive work on your first turn in this session, read \`${potetoSkillPath}\` in full (including its inline Principles index) and \`${catalog.harnessDocPath}\` once for Cursor-to-OpenCode tool and model mappings.`,
    "Apply pstack's workflow discipline, principles, and concise unslopped style throughout the session.",
    "Use `pstack_delegate` for role/model/worktree/read-only subagent delegation, `pstack_config` for model settings, and `pstack_sessions` for workspace-scoped session transcripts and history.",
    "Read leaf `principle-*` skills on demand whenever you apply a principle.",
  ].join("\n");
}

function buildPotetoModeSessionInstruction(catalog: PstackCatalog): string {
  const potetoSkillPath = path.join(catalog.root, "skills", "poteto-mode", "SKILL.md");
  return [
    `Poteto mode is active for this session (pstack ${catalog.upstreamVersion}).`,
    `Read \`${potetoSkillPath}\` in full (including its inline Principles index) and \`${catalog.harnessDocPath}\` once if you have not already read them in this session.`,
    "Follow poteto-mode's Non-negotiables, Principles, and verification rules on every turn until `/poteto-mode off` is run.",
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
  ].join("\n");
}

function buildCommentSickoSystem(catalog: PstackCatalog): string {
  const whySkillPath = path.join(catalog.root, "skills", "why", "SKILL.md");
  const base = catalog.agents.commentSicko.content;
  return [
    base,
    "",
    `OpenCode note: bundled pstack root is \`${catalog.root}\`; the **why** skill is at \`${whySkillPath}\`, and Cursor-to-OpenCode mappings are at \`${catalog.harnessDocPath}\`.`,
  ].join("\n");
}

function buildTeamKitAgentSystem(catalog: PstackCatalog, agent: PstackCatalog["agents"]["ciWatcher"]): string {
  return [
    agent.content,
    "",
    `OpenCode note: bundled cursor-team-kit files live at \`${catalog.teamKitRoot}\`; Cursor-to-OpenCode tool and model mappings are at \`${catalog.harnessDocPath}\`. Use OpenCode's native shell, read, grep, glob, and \`pstack_delegate\` tools; when an instruction names a Cursor Task subagent type, map it through the harness doc.`,
  ].join("\n");
}

function buildRuntimeContextBlock(catalog: PstackCatalog, effective: EffectiveConfig): string {
  const lines = [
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
    "",
    "Active pstack model configuration:",
    formatRoleTable(effective.budget, effective.roles),
  ];

  if (effective.unavailableModels.length > 0) {
    lines.push(
      "",
      `Warning: unavailable configured models (${effective.unavailableModels.join(", ")}). Run \`/setup-pstack\` or call \`pstack_config({ action: "list_models" })\` to update.`,
    );
  }

  lines.push("</pstack-runtime>");
  return lines.join("\n");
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

function hasRuntimeBlock(system: SessionContext["system"]): boolean {
  return system.some((part) => part.text.includes("<pstack-runtime>"));
}

function systemReferencesPstack(system: SessionContext["system"], catalog: PstackCatalog): boolean {
  for (const part of system) {
    const meta = part.metadata as
      { readonly experimental?: { readonly instructions?: ReadonlyArray<{ readonly key?: unknown }> } } | undefined;
    const entries = meta?.experimental?.instructions;
    if (Array.isArray(entries) && entries.some((entry) => entry?.key === POTETO_MODE_INSTRUCTION_KEY)) {
      return true;
    }
    if (part.text.includes(catalog.root) || part.text.includes(POTETO_MODE_INSTRUCTION_KEY)) {
      return true;
    }
  }
  return false;
}

function messagesReferencePstack(messages: SessionContext["messages"], catalog: PstackCatalog): boolean {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "tool-call") {
        if (PSTACK_TOOL_NAMES.includes(part.name)) return true;
        if (part.name === "skill" && typeof part.input === "object" && part.input !== null) {
          const id = (part.input as { readonly id?: unknown }).id;
          if (typeof id === "string" && catalog.skillIds.has(id)) return true;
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
  private readonly activePotetoSessions = new Set<string>();
  private readonly delegateManager: DelegateManager;
  private skillRegistration?: Registration;
  private agentRegistration?: Registration;
  private commandRegistration?: Registration;
  private contextHookRegistration?: Registration;
  private toolRegistration?: Registration;
  private rpcRegistration?: RpcRegistration<typeof PstackRpc>;
  private unsubscribeConfig?: () => void;

  constructor(
    private readonly host: PstackServer,
    private readonly ctx: Plugin.Context,
  ) {
    this.delegateManager = new DelegateManager(ctx, host);
  }

  static async open(host: PstackServer, ctx: Plugin.Context): Promise<PstackLocation> {
    const location = new PstackLocation(host, ctx);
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
    await this.host.acquire(this.ctx);
    this.acquired = true;

    const catalog = this.host.getCatalog();
    this.latestConfig = await this.host.resolveEffectiveConfig(this.ctx).catch((error) => {
      logWarn(`could not resolve initial pstack config: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });

    this.unsubscribeConfig = this.host.onConfigChanged(() => {
      this.reloadGeneration += 1;
      void this.ensureAgentsReloaded();
    });

    this.skillRegistration = await this.ctx.skill.transform((editor) => {
      for (const skill of catalog.skills) {
        if (editor.get(skill.id) !== undefined) continue;
        editor.add({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          autoinvoke: skill.autoinvoke,
          path: skill.path,
          content: skill.content,
        } as Parameters<typeof editor.add>[0]);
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
            if (skill.id === "poteto-mode") {
              const handled = await this.tryHandlePotetoModeSubcommand(invocation.sessionID, invocation.prompt.text);
              if (handled) return;
            }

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

    this.contextHookRegistration = await this.ctx.session.hook("context", async (event) => {
      if (hasRuntimeBlock(event.system)) return;

      const isActive =
        PSTACK_AGENTS.has(event.agent) ||
        this.activePotetoSessions.has(event.sessionID) ||
        systemReferencesPstack(event.system, catalog) ||
        messagesReferencePstack(event.messages, catalog);

      if (!isActive) return;

      const effective = await this.host.resolveEffectiveConfig(this.ctx);
      this.latestConfig = effective;
      event.system.push({
        type: "text",
        text: buildRuntimeContextBlock(catalog, effective),
      });
    });

    this.toolRegistration = await registerPstackTools(this.ctx, {
      server: this.host,
      delegateManager: this.delegateManager,
      reloadAgents: () => this.ensureAgentsReloaded(),
    });

    this.rpcRegistration = await this.ctx.rpc.register(PstackRpc, {
      getSettings: () => this.host.getSettingsView(this.ctx),
      updateSettings: ({ revision, budget, roles }) => this.host.updateSettings(this.ctx, revision, budget, roles),
      applyBudget: ({ revision, budget }) => this.host.applyBudget(this.ctx, revision, budget),
      resetSettings: ({ revision }) => this.host.resetSettings(this.ctx, revision),
    });
  }

  private async tryHandlePotetoModeSubcommand(sessionID: string, rawText: string): Promise<boolean> {
    const subcommand = rawText.trim().toLowerCase();
    if (subcommand !== "on" && subcommand !== "off" && subcommand !== "status") {
      return false;
    }

    const catalog = this.host.getCatalog();

    if (subcommand === "on") {
      await this.ctx.session.instructions.entry.put({
        sessionID,
        key: POTETO_MODE_INSTRUCTION_KEY,
        value: buildPotetoModeSessionInstruction(catalog),
      });
      this.activePotetoSessions.add(sessionID);
      await this.ctx.session.synthetic({
        sessionID,
        description: "/poteto-mode on · Session instruction enabled",
        text: `Poteto mode is now **ON** for this session (pstack ${catalog.upstreamVersion}). Run \`/poteto-mode off\` to disable or \`/poteto-mode status\` to inspect active models.`,
        resume: false,
      });
      return true;
    }

    if (subcommand === "off") {
      await this.ctx.session.instructions.entry.remove({
        sessionID,
        key: POTETO_MODE_INSTRUCTION_KEY,
      });
      this.activePotetoSessions.delete(sessionID);
      await this.ctx.session.synthetic({
        sessionID,
        description: "/poteto-mode off · Session instruction removed",
        text: "Poteto mode is now **OFF** for this session.",
        resume: false,
      });
      return true;
    }

    // subcommand === "status"
    const [entries, session, effective] = await Promise.all([
      this.ctx.session.instructions.entry.list({ sessionID }).catch(() => []),
      this.ctx.session.get({ sessionID }).catch(() => undefined),
      this.host.resolveEffectiveConfig(this.ctx),
    ]);

    const instructionActive = entries.some((entry) => entry.key === POTETO_MODE_INSTRUCTION_KEY);
    if (instructionActive) this.activePotetoSessions.add(sessionID);
    else this.activePotetoSessions.delete(sessionID);

    const agentActive = session?.agent === "poteto";
    const modeLabel =
      agentActive && instructionActive
        ? "ON (Poteto primary agent + session instruction)"
        : agentActive
          ? "ON (Poteto primary agent)"
          : instructionActive
            ? "ON (session instruction)"
            : "OFF";

    const lines = [
      `Poteto mode: **${modeLabel}**`,
      `pstack version: ${catalog.upstreamVersion} (${catalog.skills.length} skills, ${catalog.workflowSkills.length} commands)`,
      "",
      "```",
      formatRoleTable(effective.budget, effective.roles),
      "```",
    ];
    if (effective.unavailableModels.length > 0) {
      lines.push(
        "",
        `Unavailable configured models: ${effective.unavailableModels.join(", ")}. Run \`/setup-pstack\` or open Settings > pstack to update.`,
      );
    }

    await this.ctx.session.synthetic({
      sessionID,
      description: `/poteto-mode status · ${modeLabel}`,
      text: lines.join("\n"),
      resume: false,
    });
    return true;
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
        this.latestConfig = await this.host.resolveEffectiveConfig(this.ctx);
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

    await release(() => this.unsubscribeConfig?.());
    await release(() => this.delegateManager.dispose());
    await release(() => this.rpcRegistration?.dispose());
    await release(() => this.toolRegistration?.dispose());
    await release(() => this.contextHookRegistration?.dispose());
    await release(() => this.commandRegistration?.dispose());
    await release(() => this.agentRegistration?.dispose());
    await release(() => this.skillRegistration?.dispose());
    this.activePotetoSessions.clear();
    if (this.acquired) await release(() => this.host.release(this.ctx));

    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not dispose pstack location: ${errors.map(String).join(", ")}`);
    }
  }
}

export type { RoleConfig };
export { INHERIT_PARENT };
