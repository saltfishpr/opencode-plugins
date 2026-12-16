import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";

import {
  ALL_ROLE_KEYS,
  BudgetSchema,
  INHERIT_PARENT,
  isListRoleKey,
  isSingleRoleKey,
  modelVendor,
  normalizeModelSpecInput,
  type RoleConfig,
} from "./config.js";
import type { DelegateManager } from "./delegate.js";
import type { PstackServer } from "./server.js";

const WorktreeOptionSchema = z.union([
  z.boolean(),
  z.object({
    name: z.string().optional().describe("Optional worktree name."),
    branch: z.string().optional().describe("Optional starting branch or git ref for the worktree."),
  }),
]);

const DelegateToolInputSchema = z.object({
  prompt: z.string().min(1).describe("Task instruction or follow-up message for the delegated subagent."),
  role: z
    .string()
    .optional()
    .describe(
      `Optional pstack role to resolve the model from configured settings (${ALL_ROLE_KEYS.join(", ")}). Ignored when \`model\` is explicitly set.`,
    ),
  model: z
    .string()
    .optional()
    .describe(
      'Optional OpenCode model spec (`<providerID>/<modelID>` or `<providerID>/<modelID>#<variant>`, or `"inherit-parent"`). Never pass Cursor slugs; inspect enabled models with `pstack_config({ action: "list_models" })`.',
    ),
  agent: z
    .string()
    .optional()
    .describe(
      'Target agent ID. Defaults to `"poteto-agent"`. Common values: `"poteto-agent"`, `"comment-sicko"`, `"ci-watcher"`, `"thermo-nuclear-code-quality-review"`, `"general"`, `"explore"`.',
    ),
  readonly: z
    .boolean()
    .optional()
    .describe("When true, denies `edit` permissions on the child session while keeping read and MCP tools."),
  worktree: WorktreeOptionSchema.optional().describe(
    "When true or `{ name?, branch? }`, creates an isolated git worktree for the child session.",
  ),
  branch: z.string().optional().describe("Optional starting branch/ref when `worktree: true` is passed."),
  session_id: z.string().optional().describe("Existing child session ID to resume with a follow-up prompt."),
  files: z
    .array(z.string())
    .optional()
    .describe("Optional file paths (relative to workspace/worktree or absolute) to attach to the prompt."),
  background: z
    .boolean()
    .optional()
    .describe(
      "When true (default), returns immediately and delivers a `<pstack-delegate>` synthetic report to this session upon completion. Pass false to block and return the final output inline.",
    ),
  title: z.string().optional().describe("Optional short human-readable title for the child session."),
});

const ConfigToolInputSchema = z.object({
  action: z
    .enum(["get", "list_models", "set", "apply_budget", "reset"])
    .describe(
      'Action to perform: `"get"` returns current config & defaults; `"list_models"` lists enabled server models and variants; `"set"` updates budget and/or roles; `"apply_budget"` shifts reasoning variants along the effort ladder; `"reset"` restores defaults.',
    ),
  budget: BudgetSchema.optional().describe(
    'Reasoning budget (`"large"`, `"medium"`, or `"small"`). Required for `"apply_budget"`, optional for `"set"`.',
  ),
  roles: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional()
    .describe(
      'Partial or full role-to-model overrides for `"set"`. Single-model roles take a string; panel roles (`arena runners`, `arena cross-judge pool`, `interrogate reviewers`) take a string array.',
    ),
});

const SessionsToolInputSchema = z.object({
  action: z
    .enum(["list", "read"])
    .describe(
      'Action to perform: `"list"` lists recent top-level sessions in the current workspace/project; `"read"` returns compact message excerpts for a single `session_id`.',
    ),
  days: z.number().int().min(1).max(365).optional().describe('For `"list"`: lookback window in days (default 14).'),
  search: z.string().optional().describe('For `"list"`: optional substring filter on session title/content.'),
  limit: z.number().int().min(1).max(100).optional().describe('For `"list"`: maximum sessions to return (default 20).'),
  session_id: z
    .string()
    .optional()
    .describe('For `"read"`: session ID within the current workspace/project to inspect.'),
  max_messages: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('For `"read"`: maximum recent messages to include (default 40).'),
  max_chars_per_message: z
    .number()
    .int()
    .min(100)
    .max(8000)
    .optional()
    .describe('For `"read"`: maximum characters per message excerpt (default 1200).'),
});

const DAY_MS = 24 * 60 * 60 * 1000;

function mergeRolesInput(current: RoleConfig, patch: Readonly<Record<string, string | string[]>>): RoleConfig {
  const next: Record<string, string | string[]> = {
    "feature, refactoring": current["feature, refactoring"],
    "bug-fix": current["bug-fix"],
    "perf-issue": current["perf-issue"],
    hillclimb: current.hillclimb,
    "judgment and prose": current["judgment and prose"],
    "swarm workers": current["swarm workers"],
    "arena runners": [...current["arena runners"]],
    "arena cross-judge pool": [...current["arena cross-judge pool"]],
    "interrogate reviewers": [...current["interrogate reviewers"]],
  };

  for (const [key, rawValue] of Object.entries(patch)) {
    if (isSingleRoleKey(key)) {
      if (typeof rawValue !== "string") {
        throw new Error(`Role "${key}" expects a single model spec string, not an array.`);
      }
      next[key] = normalizeModelSpecInput(rawValue);
      continue;
    }
    if (isListRoleKey(key)) {
      if (!Array.isArray(rawValue)) {
        throw new Error(`Panel role "${key}" expects an array of model spec strings.`);
      }
      next[key] = rawValue.map(normalizeModelSpecInput);
      continue;
    }
    throw new Error(`Unknown pstack role "${key}". Valid roles: ${ALL_ROLE_KEYS.join(", ")}.`);
  }

  return next as unknown as RoleConfig;
}

function truncateExcerpt(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}… [truncated ${trimmed.length - maxChars} chars]`;
}

function isGlobalProject(projectID: string): boolean {
  return projectID === "global";
}

export interface RegisterPstackToolsDeps {
  readonly server: PstackServer;
  readonly delegateManager: DelegateManager;
  readonly reloadAgents: () => Promise<void>;
}

export async function registerPstackTools(ctx: Plugin.Context, deps: RegisterPstackToolsDeps): Promise<Registration> {
  return ctx.tool.transform((editor) => {
    editor.namespace({
      name: "pstack",
      description:
        "Native OpenCode tools for pstack workflows: cross-provider/worktree subagent delegation (`pstack_delegate`), real model configuration (`pstack_config`), and workspace-scoped session history mining (`pstack_sessions`).",
    });

    editor.add({
      name: "delegate",
      description:
        'Delegate a task to a subagent session with optional pstack role/model selection, read-only permissions, isolated git worktree, file attachments, or session resume. Defaults to `agent: "poteto-agent"` and `background: true` (returns immediately and posts a `<pstack-delegate>` synthetic message when done; do not poll or sleep). Pass `background: false` only when you need the final output inline.',
      input: DelegateToolInputSchema,
      options: { namespace: "pstack", codemode: false },
      execute: async (input, toolCtx) => {
        // Avoid reading `toolCtx.signal` for background launches so they do not opt into cooperative stop.
        const isForeground = input.background === false;
        const result = await deps.delegateManager.delegate(input, {
          sessionID: toolCtx.sessionID,
          agent: toolCtx.agent,
          messageID: toolCtx.messageID,
          id: toolCtx.id,
          ...(isForeground ? { signal: toolCtx.signal } : {}),
        });

        const payload =
          result.status === "running"
            ? {
                ...result,
                message: [
                  `Subagent is running in the background (sessionID: ${result.sessionID}, agent: ${result.agent}, model: ${result.model}).`,
                  "A <pstack-delegate> report will be delivered automatically when it finishes. Do not poll or sleep; continue independent work or end your turn to wait.",
                ].join("\n"),
              }
            : result;

        return {
          content: JSON.stringify(payload, null, 2),
          metadata: {
            sessionID: result.sessionID,
            agent: result.agent,
            model: result.model,
            status: result.status,
            ...(result.worktreeDirectory !== undefined ? { worktreeDirectory: result.worktreeDirectory } : {}),
          },
        };
      },
    });

    editor.add({
      name: "config",
      description:
        "Inspect and configure pstack's native OpenCode model routing and reasoning budget. Use `list_models` to detect real enabled `providerID/modelID` and `variants`, `get` to view current settings, `apply_budget` to shift reasoning variants (`large`/`medium`/`small`), `set` to persist explicit role overrides, and `reset` to restore dynamic defaults.",
      input: ConfigToolInputSchema,
      options: { namespace: "pstack", codemode: false },
      execute: async (input) => {
        if (input.action === "get") {
          const view = await deps.server.getSettingsView(ctx);
          return { content: JSON.stringify(view, null, 2) };
        }

        if (input.action === "list_models") {
          const models = await deps.server.listAvailableModels(ctx);
          return {
            content: JSON.stringify(
              {
                inherit_alias: INHERIT_PARENT,
                count: models.length,
                models: models.map((model) => ({
                  spec: `${model.providerID}/${model.modelID}`,
                  providerID: model.providerID,
                  modelID: model.modelID,
                  name: model.name,
                  vendor: modelVendor(model),
                  ...(model.family !== undefined ? { family: model.family } : {}),
                  variants: model.variants,
                })),
              },
              null,
              2,
            ),
          };
        }

        if (input.action === "set") {
          if (input.budget === undefined && input.roles === undefined) {
            throw new Error('Action "set" requires at least `budget` or `roles`.');
          }

          for (let attempt = 0; attempt < 2; attempt += 1) {
            const current = await deps.server.resolveEffectiveConfig(ctx);
            const nextBudget = input.budget ?? current.budget;
            const nextRoles = input.roles !== undefined ? mergeRolesInput(current.roles, input.roles) : current.roles;
            const outcome = await deps.server.updateSettings(ctx, current.revision, nextBudget, nextRoles);
            if (outcome.status === "conflict" && attempt === 0) continue;
            if (outcome.status === "invalid") {
              throw new Error(`Invalid pstack configuration: ${outcome.message}`);
            }
            if (outcome.status !== "ok") {
              throw new Error(`Could not save pstack configuration (${outcome.status}).`);
            }
            await deps.reloadAgents();
            const updated = await deps.server.getSettingsView(ctx);
            return {
              content: JSON.stringify({ status: "ok", settings: updated }, null, 2),
            };
          }
          throw new Error("Could not save pstack configuration due to concurrent updates.");
        }

        if (input.action === "apply_budget") {
          if (input.budget === undefined) {
            throw new Error('Action "apply_budget" requires `budget` ("large", "medium", or "small").');
          }

          for (let attempt = 0; attempt < 2; attempt += 1) {
            const current = await deps.server.resolveEffectiveConfig(ctx);
            const outcome = await deps.server.applyBudget(ctx, current.revision, input.budget);
            if (outcome.status === "conflict" && attempt === 0) continue;
            if (outcome.status !== "ok") {
              throw new Error(`Could not apply pstack budget (${outcome.status}).`);
            }
            await deps.reloadAgents();
            const updated = await deps.server.getSettingsView(ctx);
            return {
              content: JSON.stringify({ status: "ok", settings: updated }, null, 2),
            };
          }
          throw new Error("Could not apply pstack budget due to concurrent updates.");
        }

        // action === "reset"
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const current = await deps.server.resolveEffectiveConfig(ctx);
          const outcome = await deps.server.resetSettings(ctx, current.revision);
          if (outcome.status === "conflict" && attempt === 0) continue;
          if (outcome.status !== "ok") {
            throw new Error(`Could not reset pstack configuration (${outcome.status}).`);
          }
          await deps.reloadAgents();
          const updated = await deps.server.getSettingsView(ctx);
          return {
            content: JSON.stringify({ status: "ok", settings: updated }, null, 2),
          };
        }
        throw new Error("Could not reset pstack configuration due to concurrent updates.");
      },
    });

    editor.add({
      name: "sessions",
      description:
        "Inspect recent OpenCode sessions scoped strictly to the current workspace/project. Use `list` to find recent top-level sessions (supports `days`, `search`, `limit`) and `read` with `session_id` to retrieve compact message excerpts.",
      input: SessionsToolInputSchema,
      options: { namespace: "pstack", codemode: false },
      execute: async (input) => {
        const currentProjectID = ctx.location.project.id;
        const currentDirectory = ctx.location.directory;

        if (input.action === "list") {
          const days = input.days ?? 14;
          const limit = input.limit ?? 20;
          const cutoff = Date.now() - days * DAY_MS;

          const response = await ctx.session.list({
            project: currentProjectID,
            ...(isGlobalProject(currentProjectID) ? { directory: currentDirectory } : {}),
            parentID: null,
            order: "desc",
            limit: Math.min(limit * 2, 100),
            ...(input.search !== undefined && input.search.trim().length > 0 ? { search: input.search.trim() } : {}),
          });

          const filtered = response.data
            .filter((session) => {
              if (session.parentID !== undefined) return false;
              if (session.projectID !== currentProjectID) return false;
              if (isGlobalProject(currentProjectID) && session.location.directory !== currentDirectory) return false;
              return session.time.updated >= cutoff;
            })
            .slice(0, limit)
            .map((session) => ({
              session_id: session.id,
              title: session.title ?? "(untitled)",
              directory: session.location.directory,
              agent: session.agent ?? null,
              model:
                session.model !== undefined
                  ? `${session.model.providerID}/${session.model.id}${session.model.variant ? `#${session.model.variant}` : ""}`
                  : null,
              outcome: session.outcome ?? null,
              created_at: new Date(session.time.created).toISOString(),
              updated_at: new Date(session.time.updated).toISOString(),
            }));

          return {
            content: JSON.stringify(
              {
                project_id: currentProjectID,
                directory: currentDirectory,
                days,
                count: filtered.length,
                sessions: filtered,
              },
              null,
              2,
            ),
          };
        }

        // action === "read"
        const sessionID = input.session_id?.trim();
        if (!sessionID) {
          throw new Error('Action "read" requires `session_id`.');
        }

        const session = await ctx.session.get({ sessionID });
        if (session.projectID !== currentProjectID) {
          throw new Error(`Session "${sessionID}" does not belong to the current workspace/project.`);
        }
        if (isGlobalProject(currentProjectID) && session.location.directory !== currentDirectory) {
          throw new Error(`Session "${sessionID}" belongs to a different directory outside the current workspace.`);
        }

        const messages = await ctx.session.context({ sessionID });
        const maxMessages = input.max_messages ?? 40;
        const maxChars = input.max_chars_per_message ?? 1200;

        const excerpts: Array<Record<string, unknown>> = [];
        for (const msg of messages) {
          if (msg.type === "user") {
            excerpts.push({
              role: "user",
              at: new Date(msg.time.created).toISOString(),
              text: truncateExcerpt(msg.text, maxChars),
              ...(msg.skills !== undefined && msg.skills.length > 0
                ? { skills: msg.skills.map((skill) => skill.id) }
                : {}),
            });
            continue;
          }
          if (msg.type === "assistant") {
            const text = msg.content
              .filter((part): part is Extract<(typeof msg.content)[number], { type: "text" }> => part.type === "text")
              .map((part) => part.text.trim())
              .filter((part) => part.length > 0)
              .join("\n\n");
            const tools = msg.content
              .filter((part): part is Extract<(typeof msg.content)[number], { type: "tool" }> => part.type === "tool")
              .map((part) => part.name);

            if (text.length === 0 && tools.length === 0) continue;
            excerpts.push({
              role: "assistant",
              at: new Date(msg.time.created).toISOString(),
              agent: msg.agent,
              ...(text.length > 0 ? { text: truncateExcerpt(text, maxChars) } : {}),
              ...(tools.length > 0 ? { tools: [...new Set(tools)] } : {}),
              ...(msg.error !== undefined ? { error: msg.error.message } : {}),
            });
            continue;
          }
          if (msg.type === "skill") {
            excerpts.push({
              role: "skill",
              at: new Date(msg.time.created).toISOString(),
              skill: msg.skill,
            });
            continue;
          }
          if (msg.type === "compaction" && msg.status === "completed") {
            excerpts.push({
              role: "compaction",
              at: new Date(msg.time.created).toISOString(),
              summary: truncateExcerpt(msg.summary, maxChars),
            });
          }
        }

        const trimmedExcerpts =
          excerpts.length > maxMessages ? excerpts.slice(excerpts.length - maxMessages) : excerpts;

        return {
          content: JSON.stringify(
            {
              session_id: session.id,
              title: session.title ?? "(untitled)",
              directory: session.location.directory,
              agent: session.agent ?? null,
              updated_at: new Date(session.time.updated).toISOString(),
              total_messages: excerpts.length,
              returned_messages: trimmedExcerpts.length,
              messages: trimmedExcerpts,
            },
            null,
            2,
          ),
        };
      },
    });
  });
}
