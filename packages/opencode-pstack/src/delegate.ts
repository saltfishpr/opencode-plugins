import path from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionInfo, SessionMessageAssistantText } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { MailboxRpc, type MailboxSessionReservation } from "@saltfishpr/opencode-mailbox/rpc";

import {
  formatModelSpec,
  INHERIT_PARENT,
  isListRoleKey,
  isSingleRoleKey,
  LIST_ROLE_KEYS,
  modelVendor,
  normalizeModelSpecInput,
  parseModelSpec,
  pickVariantForEffort,
  SINGLE_ROLE_KEYS,
  type AvailableModel,
  type RoleKey,
} from "./config.js";
import { logWarn } from "./log.js";
import type { PstackServer } from "./server.js";

export type DelegateMailboxOption = boolean | { readonly group: string };

export interface DelegateInput {
  readonly prompt: string;
  readonly role?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly readonly?: boolean;
  readonly worktree?: boolean | { readonly name?: string; readonly branch?: string };
  readonly branch?: string;
  readonly session_id?: string;
  readonly files?: readonly string[];
  readonly background?: boolean;
  readonly title?: string;
  readonly mailbox?: DelegateMailboxOption;
}

export interface DelegateCallContext {
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly id: string;
  readonly signal?: AbortSignal;
}

export interface DelegateResult {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: string;
  readonly worktreeDirectory?: string;
  readonly mailbox?: {
    readonly address: string;
    readonly parentAddress: string;
    readonly group: string | null;
  };
  readonly status: "running" | "completed" | "failed" | "interrupted";
  readonly output?: string;
  readonly warning?: string;
}

interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

interface ResolvedModelOutcome {
  readonly ref?: ModelRef;
  readonly label: string;
  readonly warning?: string;
}

const MAX_SYNTHETIC_OUTPUT_CHARS = 32_000;

export class DelegateManager {
  private readonly watchers = new Map<string, AbortController>();
  private readonly worktreeQueues = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly server: PstackServer,
  ) {}

  async delegate(input: DelegateInput, callCtx: DelegateCallContext): Promise<DelegateResult> {
    if (this.disposed) {
      throw new Error("pstack delegate manager has been disposed.");
    }

    const isResume = input.session_id !== undefined && input.session_id.trim().length > 0;
    let existingSession: SessionInfo | undefined;
    if (isResume) {
      existingSession = await this.ctx.session.get({ sessionID: input.session_id!.trim() });
    }

    const targetAgent =
      input.agent?.trim() || (existingSession?.agent !== undefined ? existingSession.agent : "poteto-agent");

    const source = {
      type: "tool" as const,
      messageID: callCtx.messageID,
      id: callCtx.id,
    };

    // Permission check: rethrow rejections directly so OpenCode handles step termination properly.
    await this.ctx.permission.assert({
      sessionID: callCtx.sessionID,
      agent: callCtx.agent,
      source,
      action: "subagent",
      resources: [targetAgent],
    });

    const resolvedModel = await this.resolveModel(input, callCtx.sessionID);

    let worktreeDirectory: string | undefined;
    if (!isResume && (input.worktree === true || (typeof input.worktree === "object" && input.worktree !== null))) {
      // ctx.worktree.create performs no session permission check; require edit permission for repo mutation.
      await this.ctx.permission.assert({
        sessionID: callCtx.sessionID,
        agent: callCtx.agent,
        source,
        action: "edit",
        resources: ["."],
      });
      const worktreeOpts = typeof input.worktree === "object" ? input.worktree : {};
      const branch = worktreeOpts.branch?.trim() || input.branch?.trim() || undefined;
      const name = worktreeOpts.name?.trim() || undefined;
      worktreeDirectory = await this.createWorktreeSerialized({ name, branch });
    }

    const baseDir = worktreeDirectory ?? existingSession?.location.directory ?? this.ctx.location.directory;
    const files = this.buildFileAttachments(input.files, baseDir);

    let mailboxReservation: MailboxSessionReservation | undefined;
    let warning = resolvedModel.warning;
    const mailboxOption = parseMailboxOption(input.mailbox);
    if (mailboxOption.enabled) {
      try {
        mailboxReservation = await this.ctx.rpc(MailboxRpc).reserveSession({
          parentSessionID: callCtx.sessionID,
          parentAgent: callCtx.agent,
          ...(isResume && existingSession !== undefined ? { resumeSessionID: existingSession.id } : {}),
          ...(mailboxOption.group !== undefined ? { group: mailboxOption.group } : {}),
          ...(input.title !== undefined && input.title.trim().length > 0
            ? { alias: input.title.trim(), title: input.title.trim() }
            : { alias: targetAgent }),
        });
      } catch (error) {
        if (!isRpcUnavailableError(error)) {
          throw new Error(`opencode-mailbox is unavailable: ${formatRpcError(error)}`);
        }
        const mailboxWarning = "opencode-mailbox is not loaded; delegated without mailbox.";
        logWarn(mailboxWarning);
        warning = warning === undefined ? mailboxWarning : `${warning} ${mailboxWarning}`;
      }
    }

    let childSessionID: string;
    let effectiveAgent = targetAgent;
    let effectiveModelLabel = resolvedModel.label;

    try {
      if (isResume && existingSession !== undefined) {
        childSessionID = existingSession.id;
        if (resolvedModel.ref !== undefined) {
          await this.ctx.session.switchModel({ sessionID: childSessionID, model: resolvedModel.ref });
          effectiveModelLabel = formatModelRef(resolvedModel.ref);
        } else if (existingSession.model !== undefined) {
          effectiveModelLabel = formatModelRef(existingSession.model);
        }
        if (mailboxReservation !== undefined) {
          await this.activateMailbox(mailboxReservation, childSessionID, effectiveAgent, input.title);
          await this.ctx.session.instructions.entry.put({
            sessionID: childSessionID,
            key: "opencode-mailbox",
            value: mailboxReservation.constantBlock,
          });
        }
        await this.ctx.session.prompt({
          sessionID: childSessionID,
          text: input.prompt,
          ...(files !== undefined ? { files } : {}),
        });
      } else {
        const permissions =
          input.readonly === true ? [{ action: "edit", resource: "*", effect: "deny" as const }] : undefined;

        const created = await this.ctx.session.create({
          parentID: callCtx.sessionID,
          agent: targetAgent,
          ...(resolvedModel.ref !== undefined ? { model: resolvedModel.ref } : {}),
          ...(worktreeDirectory !== undefined ? { location: { directory: worktreeDirectory } } : {}),
          ...(permissions !== undefined ? { permissions } : {}),
          ...(input.title !== undefined && input.title.trim().length > 0 ? { title: input.title.trim() } : {}),
        });

        childSessionID = created.id;
        effectiveAgent = created.agent ?? targetAgent;
        if (created.model !== undefined) {
          effectiveModelLabel = formatModelRef(created.model);
        }
        if (mailboxReservation !== undefined) {
          await this.activateMailbox(mailboxReservation, childSessionID, effectiveAgent, input.title);
          await this.ctx.session.instructions.entry.put({
            sessionID: childSessionID,
            key: "opencode-mailbox",
            value: mailboxReservation.constantBlock,
          });
        }

        await this.ctx.session.prompt({
          sessionID: childSessionID,
          text: input.prompt,
          ...(files !== undefined ? { files } : {}),
        });
      }
    } catch (error) {
      if (mailboxReservation !== undefined) {
        await this.releaseMailbox(mailboxReservation.mailboxId);
      }
      throw error;
    }

    const background = input.background ?? true;
    if (background) {
      this.watchInBackground({
        parentSessionID: callCtx.sessionID,
        childSessionID,
        agent: effectiveAgent,
        model: effectiveModelLabel,
        worktreeDirectory,
        title: input.title,
      });

      return {
        sessionID: childSessionID,
        agent: effectiveAgent,
        model: effectiveModelLabel,
        ...(worktreeDirectory !== undefined ? { worktreeDirectory } : {}),
        ...(mailboxReservation !== undefined
          ? {
              mailbox: {
                address: mailboxReservation.address,
                parentAddress: mailboxReservation.parentAddress,
                group: mailboxReservation.group,
              },
            }
          : {}),
        status: "running",
        ...(warning !== undefined ? { warning } : {}),
      };
    }

    await this.ctx.session.wait(
      { sessionID: childSessionID },
      callCtx.signal !== undefined ? { signal: callCtx.signal } : undefined,
    );
    const completion = await this.readCompletion(childSessionID);
    return {
      sessionID: childSessionID,
      agent: effectiveAgent,
      model: effectiveModelLabel,
      ...(worktreeDirectory !== undefined ? { worktreeDirectory } : {}),
      ...(mailboxReservation !== undefined
        ? {
            mailbox: {
              address: mailboxReservation.address,
              parentAddress: mailboxReservation.parentAddress,
              group: mailboxReservation.group,
            },
          }
        : {}),
      status: completion.status,
      output: completion.output,
      ...(warning !== undefined ? { warning } : {}),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.watchers.values()) {
      controller.abort();
    }
    this.watchers.clear();
  }

  private async resolveModel(input: DelegateInput, parentSessionID: string): Promise<ResolvedModelOutcome> {
    const hasExplicitModel = input.model !== undefined && input.model.trim().length > 0;
    const hasRole = input.role !== undefined && input.role.trim().length > 0;
    if (!hasExplicitModel && !hasRole) {
      return { label: "agent-default" };
    }

    const effective = await this.server.resolveEffectiveConfig(this.ctx);
    let desiredSpec: string;
    let roleKey: RoleKey | undefined;

    if (hasExplicitModel) {
      desiredSpec = normalizeModelSpecInput(input.model!);
    } else {
      const candidateRole = input.role!.trim();
      if (isSingleRoleKey(candidateRole)) {
        roleKey = candidateRole;
        desiredSpec = effective.roles[candidateRole];
      } else if (isListRoleKey(candidateRole)) {
        roleKey = candidateRole;
        desiredSpec = effective.roles[candidateRole][0] ?? INHERIT_PARENT;
      } else {
        const allRoles = [...SINGLE_ROLE_KEYS, ...LIST_ROLE_KEYS].join(", ");
        throw new Error(`Unknown pstack role "${candidateRole}". Valid roles: ${allRoles}.`);
      }
    }

    if (desiredSpec === INHERIT_PARENT) {
      const parentModel = await this.readParentModel(parentSessionID);
      if (parentModel !== undefined) {
        return { ref: parentModel, label: formatModelRef(parentModel) };
      }
      return { label: INHERIT_PARENT };
    }

    const parsed = parseModelSpec(desiredSpec);
    if (parsed === undefined || parsed === null) {
      throw new Error(
        `Invalid model spec "${desiredSpec}". Use "${INHERIT_PARENT}" or "<providerID>/<modelID>[#<variant>]". Call pstack_config({ action: "list_models" }) to inspect enabled models.`,
      );
    }

    const match = effective.availableModels.find(
      (model) => model.providerID === parsed.providerID && model.modelID === parsed.modelID,
    );

    if (match !== undefined) {
      if (parsed.variant === undefined || match.variants.includes(parsed.variant)) {
        const ref: ModelRef = {
          providerID: match.providerID,
          id: match.modelID,
          ...(parsed.variant !== undefined ? { variant: parsed.variant } : {}),
        };
        return { ref, label: formatModelRef(ref) };
      }

      const fallbackVariant = pickVariantForEffort(match.variants, "high");
      const ref: ModelRef = {
        providerID: match.providerID,
        id: match.modelID,
        ...(fallbackVariant !== undefined ? { variant: fallbackVariant } : {}),
      };
      const supported = match.variants.length > 0 ? match.variants.join(", ") : "none";
      return {
        ref,
        label: formatModelRef(ref),
        warning: `Variant "${parsed.variant}" is not available on "${match.providerID}/${match.modelID}" (supported: ${supported}); fell back to "${formatModelRef(ref)}".`,
      };
    }

    const suggestions = suggestSameFamilyModels(parsed.providerID, parsed.modelID, effective.availableModels);
    const suggestionText =
      suggestions.length > 0
        ? ` Available alternatives: ${suggestions.join(", ")}.`
        : ' Call pstack_config({ action: "list_models" }) to see enabled models.';

    if (hasExplicitModel) {
      throw new Error(`Model "${desiredSpec}" is not enabled on this OpenCode server.${suggestionText}`);
    }

    const parentModel = await this.readParentModel(parentSessionID);
    return {
      ref: parentModel,
      label: parentModel !== undefined ? formatModelRef(parentModel) : INHERIT_PARENT,
      warning: `Configured model "${desiredSpec}" for role "${roleKey}" is unavailable; fell back to parent session model.${suggestionText}`,
    };
  }

  private async readParentModel(parentSessionID: string): Promise<ModelRef | undefined> {
    try {
      const parent = await this.ctx.session.get({ sessionID: parentSessionID });
      if (parent.model === undefined) return undefined;
      return {
        providerID: parent.model.providerID,
        id: parent.model.id,
        ...(parent.model.variant !== undefined ? { variant: parent.model.variant } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private createWorktreeSerialized(options: { readonly name?: string; readonly branch?: string }): Promise<string> {
    const projectID = this.ctx.location.project.id;
    const previous = this.worktreeQueues.get(projectID) ?? Promise.resolve();

    const task = previous.then(async () => {
      const created = await this.ctx.worktree.create({
        projectID,
        from: this.ctx.location.directory,
        ...(options.branch !== undefined ? { branch: options.branch } : {}),
        ...(options.name !== undefined ? { name: options.name } : {}),
      });
      return created.directory;
    });

    const settled = task.then(
      () => {},
      () => {},
    );
    this.worktreeQueues.set(projectID, settled);
    void settled.finally(() => {
      if (this.worktreeQueues.get(projectID) === settled) {
        this.worktreeQueues.delete(projectID);
      }
    });

    return task;
  }

  private buildFileAttachments(
    files: readonly string[] | undefined,
    baseDir: string,
  ):
    | Array<{
        readonly uri: string;
        readonly source: { readonly type: "uri"; readonly uri: string };
        readonly name: string;
      }>
    | undefined {
    if (files === undefined || files.length === 0) return undefined;
    return files
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(entry)) {
          return {
            uri: entry,
            source: { type: "uri" as const, uri: entry },
            name: path.basename(entry),
          };
        }
        const absolute = path.isAbsolute(entry) ? entry : path.resolve(baseDir, entry);
        const uri = pathToFileURL(absolute).href;
        return {
          uri,
          source: { type: "uri" as const, uri },
          name: path.basename(absolute),
        };
      });
  }

  private watchInBackground(meta: {
    readonly parentSessionID: string;
    readonly childSessionID: string;
    readonly agent: string;
    readonly model: string;
    readonly worktreeDirectory?: string;
    readonly title?: string;
  }): void {
    const existing = this.watchers.get(meta.childSessionID);
    existing?.abort();

    const controller = new AbortController();
    this.watchers.set(meta.childSessionID, controller);

    void (async () => {
      try {
        await this.ctx.session.wait({ sessionID: meta.childSessionID }, { signal: controller.signal });
        if (controller.signal.aborted || this.disposed) return;

        const completion = await this.readCompletion(meta.childSessionID);
        if (controller.signal.aborted || this.disposed) return;

        const attrs = [
          `session_id="${meta.childSessionID}"`,
          `agent="${meta.agent}"`,
          `model="${meta.model}"`,
          `status="${completion.status}"`,
          ...(meta.worktreeDirectory !== undefined ? [`worktree="${meta.worktreeDirectory}"`] : []),
        ].join(" ");

        const body = truncateText(completion.output, MAX_SYNTHETIC_OUTPUT_CHARS);
        const text = `<pstack-delegate ${attrs}>\n${body}\n</pstack-delegate>`;

        await this.ctx.session.synthetic({
          sessionID: meta.parentSessionID,
          text,
          description: meta.title
            ? `pstack delegate finished (${meta.agent}): ${meta.title}`
            : `pstack delegate finished (${meta.agent}, ${meta.childSessionID})`,
          resume: true,
        });
      } catch (error) {
        if (controller.signal.aborted || this.disposed) return;
        const message = error instanceof Error ? error.message : String(error);
        logWarn(`background delegate ${meta.childSessionID} watcher failed: ${message}`);
        await this.ctx.session
          .synthetic({
            sessionID: meta.parentSessionID,
            text: `<pstack-delegate session_id="${meta.childSessionID}" agent="${meta.agent}" model="${meta.model}" status="failed">\nDelegate watcher error: ${message}\n</pstack-delegate>`,
            description: `pstack delegate failed (${meta.agent}, ${meta.childSessionID})`,
            resume: true,
          })
          .catch(() => {});
      } finally {
        if (this.watchers.get(meta.childSessionID) === controller) {
          this.watchers.delete(meta.childSessionID);
        }
      }
    })();
  }

  private async activateMailbox(
    reservation: MailboxSessionReservation,
    sessionID: string,
    agent: string,
    title: string | undefined,
  ): Promise<void> {
    try {
      await this.ctx.rpc(MailboxRpc).activateSession({
        mailboxId: reservation.mailboxId,
        sessionID,
        agent,
        ...(title !== undefined ? { title } : {}),
      });
    } catch (error) {
      throw new Error(`Could not activate mailbox ${reservation.address}: ${formatRpcError(error)}`);
    }
  }

  private async releaseMailbox(mailboxId: string): Promise<void> {
    await this.ctx
      .rpc(MailboxRpc)
      .releaseMailbox({ mailboxId })
      .catch(() => {});
  }

  private async readCompletion(sessionID: string): Promise<{
    readonly status: "completed" | "failed" | "interrupted";
    readonly output: string;
  }> {
    const [info, messages] = await Promise.all([
      this.ctx.session.get({ sessionID }).catch(() => undefined),
      this.ctx.session.context({ sessionID }).catch(() => []),
    ]);

    const status =
      info?.outcome === "failed" ? "failed" : info?.outcome === "interrupted" ? "interrupted" : "completed";

    const assistantTexts: string[] = [];
    let lastError: string | undefined;

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg === undefined) continue;
      if (msg.type === "user") break;
      if (msg.type !== "assistant") continue;

      if (msg.error !== undefined && lastError === undefined) {
        lastError = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
      }

      const textParts = msg.content
        .filter((part): part is SessionMessageAssistantText => part.type === "text")
        .map((part) => part.text.trim())
        .filter((part) => part.length > 0);
      if (textParts.length > 0) {
        assistantTexts.unshift(textParts.join("\n\n"));
      }
    }

    if (assistantTexts.length > 0) {
      return { status, output: assistantTexts.join("\n\n") };
    }
    if (lastError !== undefined) {
      return { status: "failed", output: `Error: ${lastError}` };
    }
    return { status, output: "(No assistant text output produced.)" };
  }
}

function formatModelRef(ref: ModelRef): string {
  return formatModelSpec({
    providerID: ref.providerID,
    modelID: ref.id,
    variant: ref.variant,
  });
}

function suggestSameFamilyModels(
  providerID: string,
  modelID: string,
  availableModels: readonly AvailableModel[],
): string[] {
  const targetVendor = modelVendor({ providerID, modelID, name: modelID });
  const sameVendor = availableModels.filter((model) => modelVendor(model) === targetVendor);
  const pool = sameVendor.length > 0 ? sameVendor : availableModels;
  return pool.slice(0, 6).map((model) => {
    const base = `${model.providerID}/${model.modelID}`;
    return model.variants.length > 0 ? `${base} (variants: ${model.variants.join(", ")})` : base;
  });
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated ${omitted} characters]`;
}

function parseMailboxOption(
  mailbox: DelegateMailboxOption | undefined,
): { readonly enabled: true; readonly group?: string } | { readonly enabled: false } {
  if (mailbox === true) return { enabled: true };
  if (typeof mailbox === "object" && mailbox !== null) {
    return { enabled: true, group: mailbox.group };
  }
  return { enabled: false };
}

function isRpcUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  return record.type === "rpc.unavailable" || isRpcUnavailableError(record.cause);
}

function formatRpcError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}
