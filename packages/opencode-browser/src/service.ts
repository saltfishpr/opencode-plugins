import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "@opencode/plugin";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import {
  Error as ToolError,
  type ToolContext,
  type Info as ToolInfo,
  type Result as ToolResult,
} from "@opencode/plugin/promise/tool";

import {
  startBrowserMcpServer,
  UnknownBrowserMcpToolError,
  type BrowserMcpEndpoint,
  type BrowserMcpService,
  type McpToolDescriptor,
} from "./mcp.js";
import { BrowserNotifier } from "./notifier.js";
import type { BrowserReserveOutput } from "./rpc.js";
import { decodeToolInput, effectSchemaToMcpJsonSchema, READ_ONLY_TOOLS } from "./schema.js";
import { BrowserStore, type AcpReservationState, type StoredTabRecord } from "./store.js";

const MAX_LINEAGE_HOPS = 32;
const MAX_CONCURRENT_SCREENSHOTS = 2;
const TRACE_OWNER_TTL_MS = 35_000;
const TAB_ACCESS_DENIED_MESSAGE = "Tab not found or not owned by this session.";

const EXPORT_TOOLS: ReadonlySet<string> = new Set([
  "browser_screenshot",
  "browser_files_get",
  "browser_trace_stop",
  "browser_cpu_stop",
  "browser_heap_snapshot",
  "browser_lighthouse",
]);

const NAVIGATION_TOOLS: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
]);

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type PermissionRule = {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
};

export interface OriginalBrowserTool {
  readonly id: string;
  readonly mcpName: string;
  readonly info: ToolInfo & { readonly id: string };
  readonly execute: ToolInfo["execute"];
}

export interface InFlightExport {
  readonly rootSessionID: string;
  readonly expectedHash: string;
}

export interface ActiveTraceOwner {
  readonly ownerId: string;
  readonly ownerLabel: string;
  readonly tabID: string;
  readonly rootSessionID: string;
  readonly startedAt: number;
}

export interface LocationState {
  readonly ctx: Plugin.Context;
  readonly originalTools: Map<string, OriginalBrowserTool>;
  readonly inFlightExports: Map<string, InFlightExport>;
  activeTraceOwner?: ActiveTraceOwner;
  ensureWrapped?: () => Promise<void>;
}

export interface SessionLineage {
  readonly session: SessionInfo;
  readonly parentSessionID: string | undefined;
  readonly rootSession: SessionInfo;
  readonly ancestorSessionIds: readonly string[];
  readonly ancestorOwnerIds: readonly string[];
}

interface NativeCaller {
  readonly kind: "native";
  readonly ownerId: string;
  readonly ownerLabel: string;
  readonly parentSessionID: string;
  readonly rootSessionID: string;
  readonly rootSession: SessionInfo;
  readonly ancestorOwnerIds: readonly string[];
  readonly ancestorSessionIds: readonly string[];
  readonly toolCtx: ToolContext;
}

interface AcpCaller {
  readonly kind: "acp";
  readonly ownerId: string;
  readonly ownerLabel: string;
  readonly parentSessionID: string;
  readonly rootSessionID: string;
  readonly rootSession: SessionInfo;
  readonly ancestorOwnerIds: readonly string[];
  readonly ancestorSessionIds: readonly string[];
}

type BrowserCaller = NativeCaller | AcpCaller;

class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<{ resolve: (release: () => void) => void; reject: (error: unknown) => void }> = [];

  constructor(maxPermits: number) {
    this.available = maxPermits;
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next !== undefined) {
        next.resolve(this.createReleaser());
      } else {
        this.available += 1;
      }
    };
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new ToolError({ message: "Browser screenshot cancelled." }));
    }
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve(this.createReleaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve: (release: () => void) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(release);
        },
        reject: (error: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new ToolError({ message: "Browser screenshot cancelled." }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && "message" in error) return String(error.message);
  return String(error);
}

function isEnoent(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR")
  );
}

function canAccess(caller: Pick<BrowserCaller, "ownerId">, tab: StoredTabRecord): boolean {
  return tab.ownerId === caller.ownerId || tab.ancestorOwnerIds.includes(caller.ownerId);
}

function formatNativeOwnerLabel(sessionID: string, title?: string): string {
  const cleanTitle = title?.trim();
  return cleanTitle ? `${sessionID} (${JSON.stringify(cleanTitle)})` : sessionID;
}

function formatAcpOwnerLabel(taskId: string, agent?: string, title?: string): string {
  const prefix = agent?.trim() ? `${agent.trim()}:${taskId}` : taskId;
  const cleanTitle = title?.trim();
  return cleanTitle ? `${prefix} (${JSON.stringify(cleanTitle)})` : prefix;
}

function isPathInside(parentDir: string, targetPath: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function stripLineSuffix(value: string): string {
  return value.replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?:?)$/i, "");
}

function hasScheme(value: string): boolean {
  return /^[a-z][a-z\d+.-]+:/i.test(value);
}

function isPreviewRelativePathValid(relPath: string): boolean {
  return (
    !/^[a-z]:\//i.test(relPath) &&
    relPath.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && !/[\\\x00-\x1f]/.test(part))
  );
}

function resolveUploadPath(directory: string, rawInput: string): string {
  const trimmed = rawInput.trim();
  const home = homedir();
  const expanded =
    trimmed === "~"
      ? home
      : /^~\//.test(trimmed) || (process.platform === "win32" && trimmed.startsWith("~\\"))
        ? path.join(home, trimmed.slice(2))
        : trimmed;
  return path.resolve(directory, expanded);
}

function resolvePreviewFilePath(directory: string, rawInput: string, rootSessionID: string): string {
  const value = rawInput.trim();
  if (value.length === 0) {
    throw new ToolError({
      metadata: { code: "invalid_path" },
      message: "Workspace file path must not be empty.",
    });
  }

  if (/^workspace:/i.test(value)) {
    const prefix = `workspace://${rootSessionID.toLowerCase()}/`;
    if (value.slice(0, prefix.length).toLowerCase() !== prefix) {
      throw new ToolError({
        metadata: { code: "outside_workspace" },
        message: "This workspace: address does not belong to the active session workspace.",
      });
    }
    const encoded = value.slice(prefix.length).split(/[?#]/, 1)[0] ?? "";
    if (encoded.length === 0 || /%(?:2f|5c)/i.test(encoded)) {
      throw new ToolError({
        metadata: { code: "invalid_path" },
        message: "This path is not a valid workspace filename on the server.",
      });
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      throw new ToolError({
        metadata: { code: "invalid_path" },
        message: "This path is not a valid workspace filename on the server.",
      });
    }
    if (!isPreviewRelativePathValid(decoded)) {
      throw new ToolError({
        metadata: { code: "invalid_path" },
        message: "This path is not a valid workspace filename on the server.",
      });
    }
    return path.resolve(directory, decoded);
  }

  if (/^file:/i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new ToolError({
        metadata: { code: "invalid_path" },
        message: "This file: address is not valid.",
      });
    }
    if (parsed.hostname.length > 0) {
      throw new ToolError({
        metadata: { code: "outside_workspace" },
        message: "Remote file: hosts are not allowed.",
      });
    }
    let local: string;
    try {
      local = fileURLToPath(parsed);
    } catch {
      throw new ToolError({
        metadata: { code: "invalid_path" },
        message: "This file: address cannot be resolved to a local path.",
      });
    }
    return path.resolve(directory, stripLineSuffix(local));
  }

  if (hasScheme(value)) {
    throw new ToolError({
      metadata: { code: "invalid_path" },
      message: `Expected a workspace file path, got address ${JSON.stringify(value)}.`,
    });
  }

  return path.resolve(directory, stripLineSuffix(value));
}

function isHtmlFilePath(resolvedPath: string): boolean {
  const withoutQueryOrHash = resolvedPath.split(/[?#]/, 1)[0] ?? resolvedPath;
  const base = path.basename(withoutQueryOrHash);
  // A dotfile named literally `.html` or `.htm` is not an HTML page (matches Desktop artifactKind).
  return /^.+?\.(?:html|htm)$/i.test(base);
}

async function resolveNearestExistingRealpath(targetPath: string): Promise<string> {
  let cursor = targetPath;
  const missingSegments: string[] = [];
  while (true) {
    try {
      const resolved = await realpath(cursor);
      return missingSegments.length === 0 ? resolved : path.join(resolved, ...missingSegments.reverse());
    } catch (error) {
      if (!isEnoent(error)) throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function assertNativeReadPermission(
  ctx: Plugin.Context,
  toolCtx: ToolContext,
  paths: readonly string[],
  options: { readonly allowMissing: boolean },
): Promise<void> {
  const directory = String(ctx.location.directory);
  const projectDir = String(ctx.location.project.directory);
  const projectRoot = path.parse(projectDir).root;

  const authorizeBatch = async (batch: readonly string[]) => {
    if (batch.length === 0) return;
    const outside = batch.filter(
      (file) => !isPathInside(directory, file) && (projectDir === projectRoot || !isPathInside(projectDir, file)),
    );
    const invocation = {
      sessionID: toolCtx.sessionID,
      agent: toolCtx.agent,
      source: { type: "tool" as const, messageID: String(toolCtx.messageID), id: String(toolCtx.id) },
      metadata: { input: { paths: [...batch] } },
    };
    if (outside.length > 0) {
      const externalResources = Array.from(
        new Set(outside.map((file) => path.join(path.dirname(file), "*").replaceAll("\\", "/"))),
      );
      await ctx.permission.assert({
        ...invocation,
        action: "external_directory",
        resources: externalResources,
        save: [],
      });
    }
    const readResources = batch.map((file) =>
      (outside.includes(file) ? file : path.relative(directory, file) || ".").replaceAll("\\", "/"),
    );
    await ctx.permission.assert({
      ...invocation,
      action: "read",
      resources: readResources,
      save: [],
    });
  };

  await authorizeBatch(paths);

  const realDirectory = await realpath(directory).catch(() => directory);
  const physicalChanged: string[] = [];
  for (const file of paths) {
    try {
      const resolved = await realpath(file);
      // Keep the workspace's own spelling when the workspace root itself traverses a symlink (e.g. macOS /var -> /private/var).
      const normalizedPhysical = isPathInside(realDirectory, resolved)
        ? path.resolve(directory, path.relative(realDirectory, resolved))
        : resolved;
      if (normalizedPhysical !== file) physicalChanged.push(normalizedPhysical);
    } catch (error) {
      if (options.allowMissing && isEnoent(error)) continue;
      throw new ToolError({
        message: `Cannot read file ${file} on the server: ${errorMessage(error)}`,
        error,
      });
    }
  }

  if (physicalChanged.length > 0) {
    await authorizeBatch(physicalChanged);
  }
}

async function assertAcpWorkspaceContainment(
  ctx: Plugin.Context,
  paths: readonly string[],
  options: { readonly allowMissing: boolean },
): Promise<void> {
  const directory = String(ctx.location.directory);
  let realWorkspace: string;
  try {
    realWorkspace = await realpath(directory);
  } catch (error) {
    throw new ToolError({
      metadata: { code: "outside_workspace" },
      message: `Could not verify workspace directory: ${errorMessage(error)}`,
      error,
    });
  }

  for (const file of paths) {
    if (!isPathInside(directory, file)) {
      throw new ToolError({
        metadata: { code: "outside_workspace" },
        message: "ACP browser tasks may only access files inside the workspace directory.",
      });
    }
    let physical: string;
    try {
      physical = options.allowMissing ? await resolveNearestExistingRealpath(file) : await realpath(file);
    } catch (error) {
      throw new ToolError({
        message: `Cannot resolve file ${file} inside the workspace: ${errorMessage(error)}`,
        error,
      });
    }
    if (!isPathInside(realWorkspace, physical)) {
      throw new ToolError({
        metadata: { code: "outside_workspace" },
        message: "ACP browser tasks may only access files inside the workspace directory.",
      });
    }
  }
}

function isInsideBrowserExports(
  resource: string,
  expectedHash: string,
  action: "edit" | "external_directory",
): boolean {
  if (resource.length === 0 || resource.includes("\0")) return false;
  const forward = resource.replaceAll("\\", "/");
  if (forward.startsWith("//")) return false;
  const isAbsolute = forward.startsWith("/") || /^[a-zA-Z]:\//.test(forward);
  if (!isAbsolute) return false;
  // Reject raw `..` segments before normalization so symlinked subpaths cannot traverse out.
  if (forward.split("/").some((seg) => seg === "..")) return false;

  const normalized = path.posix.normalize(forward);
  const marker = `/browser-exports/${expectedHash}/`;
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex < 0) return false;

  const rest = normalized.slice(markerIndex + marker.length);
  if (rest.length === 0) return false;

  const segments = rest.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }

  if (action === "edit") {
    return !/[*?]/.test(rest);
  }

  // For `external_directory`, allow at most a trailing wildcard `*` segment (e.g. `.../0/*`).
  return segments.every((seg, index) => {
    if (index === segments.length - 1 && seg === "*") return true;
    return !/[*?]/.test(seg);
  });
}

function hasEffectiveAllowRule(
  rules: readonly PermissionRule[] | undefined,
  action: string,
  resource: string,
): boolean {
  if (!rules || rules.length === 0) return false;
  let effect: PermissionRule["effect"] | undefined;
  for (const rule of rules) {
    if (rule.action === action && rule.resource === resource) {
      effect = rule.effect;
    }
  }
  return effect === "allow";
}

function hasExplicitDenyRule(rules: readonly PermissionRule[] | undefined, action: string, resource: string): boolean {
  if (!rules || rules.length === 0) return false;
  let effect: PermissionRule["effect"] | undefined;
  for (const rule of rules) {
    if (rule.action === action && rule.resource === resource) {
      effect = rule.effect;
    }
  }
  return effect === "deny";
}

function rulesEqual(a: readonly PermissionRule[], b: readonly PermissionRule[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (rule, index) =>
      rule.action === b[index]?.action && rule.resource === b[index]?.resource && rule.effect === b[index]?.effect,
  );
}

function applyDesiredRules(current: readonly PermissionRule[], desired: readonly PermissionRule[]): PermissionRule[] {
  const next: PermissionRule[] = [...current];
  for (const rule of desired) {
    const lastMatching = (() => {
      for (let i = next.length - 1; i >= 0; i -= 1) {
        const candidate = next[i]!;
        if (candidate.action === rule.action && candidate.resource === rule.resource) {
          return candidate;
        }
      }
      return undefined;
    })();
    if (lastMatching !== undefined && lastMatching.effect === rule.effect) {
      continue;
    }
    next.push(rule);
  }
  return next;
}

export class BrowserService implements BrowserMcpService {
  readonly store: BrowserStore;
  readonly notifier: BrowserNotifier;
  private readonly locations = new Map<Plugin.Context, LocationState>();
  private readonly screenshotSemaphore = new AsyncSemaphore(MAX_CONCURRENT_SCREENSHOTS);
  private mcpEndpoint?: BrowserMcpEndpoint;
  private mcpStarting?: Promise<string>;

  constructor(store = new BrowserStore(), notifier = new BrowserNotifier()) {
    this.store = store;
    this.notifier = notifier;
  }

  registerLocation(ctx: Plugin.Context, ensureWrapped?: () => Promise<void>): LocationState {
    let loc = this.locations.get(ctx);
    if (loc === undefined) {
      loc = {
        ctx,
        originalTools: new Map(),
        inFlightExports: new Map(),
        ...(ensureWrapped !== undefined ? { ensureWrapped } : {}),
      };
      this.locations.set(ctx, loc);
    } else if (ensureWrapped !== undefined) {
      loc.ensureWrapped = ensureWrapped;
    }
    return loc;
  }

  unregisterLocation(ctx: Plugin.Context): void {
    this.store.releaseForLocation(ctx);
    this.locations.delete(ctx);
  }

  getLocation(ctx: Plugin.Context): LocationState | undefined {
    return this.locations.get(ctx);
  }

  resetOriginalTools(ctx: Plugin.Context): void {
    const loc = this.registerLocation(ctx);
    loc.originalTools.clear();
  }

  captureOriginalTool(
    ctx: Plugin.Context,
    id: string,
    info: ToolInfo & { readonly id: string },
    execute: ToolInfo["execute"],
  ): boolean {
    if (!id.startsWith("browser_") || info.options?.permission !== "browser") {
      return false;
    }
    const loc = this.registerLocation(ctx);
    loc.originalTools.set(id, {
      id,
      mcpName: id.slice("browser_".length),
      info,
      execute,
    });
    return true;
  }

  async ensureMcpEndpoint(): Promise<string> {
    if (this.mcpEndpoint !== undefined) return this.mcpEndpoint.url;
    if (this.mcpStarting !== undefined) return this.mcpStarting;
    this.mcpStarting = (async () => {
      const endpoint = await startBrowserMcpServer(this);
      this.mcpEndpoint = endpoint;
      return endpoint.url;
    })().finally(() => {
      this.mcpStarting = undefined;
    });
    return this.mcpStarting;
  }

  async close(): Promise<void> {
    this.store.clearAllReservations();
    this.locations.clear();
    if (this.mcpEndpoint !== undefined) {
      const endpoint = this.mcpEndpoint;
      this.mcpEndpoint = undefined;
      await endpoint.close().catch(() => {});
    }
  }

  async resolveSessionLineage(ctx: Plugin.Context, sessionID: string): Promise<SessionLineage> {
    const first = await ctx.session.get({ sessionID });
    let current = first;
    const ancestorSessionIds: string[] = [];
    const ancestorOwnerIds: string[] = [];
    const seen = new Set<string>([String(first.id)]);

    for (let hop = 0; hop < MAX_LINEAGE_HOPS; hop += 1) {
      if (current.parentID === undefined) break;
      const parentID = String(current.parentID);
      if (seen.has(parentID)) break;
      seen.add(parentID);
      const parent = await ctx.session.get({ sessionID: parentID });
      ancestorSessionIds.push(String(parent.id));
      ancestorOwnerIds.push(`native:${String(parent.id)}`);
      current = parent;
    }

    return {
      session: first,
      parentSessionID: first.parentID === undefined ? undefined : String(first.parentID),
      rootSession: current,
      ancestorSessionIds,
      ancestorOwnerIds,
    };
  }

  private buildSyntheticRootContext(
    rootSession: SessionInfo,
    options: {
      readonly callID?: string;
      readonly fallbackAgent?: string;
      readonly messageID?: string;
      readonly signal?: AbortSignal;
      readonly progress?: ToolContext["progress"];
      readonly toolCalls?: ToolContext["tool"];
    } = {},
  ): ToolContext {
    const callID = options.callID ?? `call_browser_${randomUUID()}`;
    const agent = (rootSession.agent ?? options.fallbackAgent ?? "build") as ToolContext["agent"];
    const messageID = (options.messageID ?? `msg_browser_${randomUUID()}`) as ToolContext["messageID"];
    const signal = options.signal ?? new AbortController().signal;
    return {
      sessionID: rootSession.id as ToolContext["sessionID"],
      agent,
      messageID,
      id: callID as ToolContext["id"],
      signal,
      progress: options.progress ?? (async () => {}),
      tool:
        options.toolCalls ??
        ({
          call: () => {
            throw new Error("Nested tool calls are unavailable in synthetic browser context.");
          },
        } as unknown as ToolContext["tool"]),
    };
  }

  async isRootBrowserAttached(ctx: Plugin.Context, rootSession: SessionInfo): Promise<boolean> {
    if (!hasEffectiveAllowRule(rootSession.permissions, "browser", "*")) {
      return false;
    }
    const loc = this.locations.get(ctx);
    if (loc !== undefined && loc.originalTools.size === 0 && loc.ensureWrapped !== undefined) {
      await loc.ensureWrapped();
    }
    const origTabsList = loc?.originalTools.get("browser_tabs_list");
    if (origTabsList === undefined) {
      return false;
    }

    const syntheticCtx = this.buildSyntheticRootContext(rootSession);
    try {
      const result = await origTabsList.execute({}, syntheticCtx);
      const output = result?.output;
      if (isRecord(output) && output.connected === false) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async syncChildPromptPermissions(ctx: Plugin.Context, sessionID: string): Promise<void> {
    const loc = this.locations.get(ctx);
    if (loc !== undefined && loc.originalTools.size === 0 && loc.ensureWrapped !== undefined) {
      await loc.ensureWrapped();
    }

    const session = await ctx.session.get({ sessionID }).catch(() => undefined);
    if (session === undefined || session.parentID === undefined) return;

    const lineage = await this.resolveSessionLineage(ctx, sessionID).catch(() => undefined);
    if (lineage === undefined) return;

    const attached = await this.isRootBrowserAttached(ctx, lineage.rootSession);
    const current: readonly PermissionRule[] = session.permissions ?? [];
    const desired: PermissionRule[] = [];

    if (attached && !hasExplicitDenyRule(current, "browser", "*")) {
      desired.push(
        { action: "browser", resource: "*", effect: "allow" },
        { action: "skill", resource: "browser", effect: "allow" },
      );
    }
    desired.push({ action: "rune_browser_*", resource: "*", effect: "deny" });

    const next = applyDesiredRules(current, desired);
    if (rulesEqual(current, next)) return;

    await ctx.session.update({
      sessionID,
      permissions: next,
    });
  }

  async clearForkedNotification(ctx: Plugin.Context, sessionID: string): Promise<void> {
    await this.notifier.clearForkedNotification(ctx, sessionID);
  }

  async handleSessionDeleted(ctx: Plugin.Context, sessionID: string): Promise<void> {
    this.store.releaseForRoot(sessionID);
    await this.store.clearRoot(ctx, sessionID).catch(() => {});
    await this.notifier.clearForkedNotification(ctx, sessionID).catch(() => {});
    const loc = this.locations.get(ctx);
    if (
      loc?.activeTraceOwner !== undefined &&
      (loc.activeTraceOwner.rootSessionID === sessionID || loc.activeTraceOwner.ownerId === `native:${sessionID}`)
    ) {
      loc.activeTraceOwner = undefined;
    }
  }

  handlePermissionEvaluate(ctx: Plugin.Context, event: PermissionEvaluation): void {
    const loc = this.locations.get(ctx);
    if (loc === undefined) return;
    if (event.source?.type !== "tool") return;
    if (event.effect === "deny") return;
    if (event.action !== "edit" && event.action !== "external_directory") return;

    const inflight = loc.inFlightExports.get(event.source.id);
    if (inflight === undefined) return;
    if (String(event.sessionID) !== inflight.rootSessionID) return;
    if (event.resources.length === 0) return;

    const allInsideExportRoot = event.resources.every((resource) =>
      isInsideBrowserExports(resource, inflight.expectedHash, event.action as "edit" | "external_directory"),
    );
    if (allInsideExportRoot) {
      event.effect = "allow";
    }
  }

  async reserveDelegation(
    ctx: Plugin.Context,
    input: {
      readonly parentSessionID: string;
      readonly taskId: string;
      readonly agent?: string;
      readonly title?: string;
    },
  ): Promise<BrowserReserveOutput> {
    this.registerLocation(ctx);
    const lineage = await this.resolveSessionLineage(ctx, input.parentSessionID);
    const attached = await this.isRootBrowserAttached(ctx, lineage.rootSession);
    if (!attached) {
      return { available: false };
    }

    const url = await this.ensureMcpEndpoint();
    const parentId = String(lineage.session.id);
    const ancestorSessionIds = Array.from(new Set([parentId, ...lineage.ancestorSessionIds]));
    const ancestorOwnerIds = Array.from(new Set([`native:${parentId}`, ...lineage.ancestorOwnerIds]));

    const { reservationId, token } = this.store.createAcpReservation({
      locationCtx: ctx,
      parentSessionID: parentId,
      rootSessionID: String(lineage.rootSession.id),
      ancestorOwnerIds,
      ancestorSessionIds,
      taskId: input.taskId,
      agent: input.agent,
      title: input.title,
    });

    return {
      available: true,
      reservationId,
      mcp: {
        type: "http",
        name: "browser",
        url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      },
    };
  }

  activateDelegation(input: {
    readonly reservationId: string;
    readonly acpSessionID?: string;
    readonly agent?: string;
    readonly title?: string;
  }): { readonly active: boolean } {
    const delegation = this.store.activateAcpReservation(input);
    return { active: delegation !== undefined };
  }

  releaseDelegation(input: { readonly reservationId: string }): { readonly released: boolean } {
    return { released: this.store.releaseAcpReservation(input.reservationId) };
  }

  tokenState(token: string): AcpReservationState | null {
    return this.store.lookupToken(token)?.state ?? null;
  }

  async getBrowserSkill(token: string): Promise<string | undefined> {
    const entry = this.store.lookupToken(token);
    if (entry === null) return undefined;
    const loc = this.locations.get(entry.delegation.locationCtx);
    if (loc === undefined) return undefined;

    try {
      const { data } = await loc.ctx.skill.list();
      return data.find((skill) => skill.id === "browser")?.content.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async listMcpTools(token: string): Promise<readonly McpToolDescriptor[]> {
    const entry = this.store.lookupToken(token);
    if (entry === null) {
      throw new Error("unauthenticated");
    }
    const loc = this.locations.get(entry.delegation.locationCtx);
    if (loc === undefined) return [];

    const descriptors: McpToolDescriptor[] = [];
    for (const orig of loc.originalTools.values()) {
      const inputSchema = await effectSchemaToMcpJsonSchema(orig.info.input);
      descriptors.push({
        name: orig.mcpName,
        description: orig.info.description,
        inputSchema,
        ...(READ_ONLY_TOOLS.has(orig.mcpName) ? { annotations: { readOnlyHint: true as const } } : {}),
      });
    }
    return descriptors;
  }

  async executeForNative(
    ctx: Plugin.Context,
    toolId: string,
    input: unknown,
    toolCtx: ToolContext,
  ): Promise<ToolResult> {
    const loc = this.locations.get(ctx);
    const orig = loc?.originalTools.get(toolId);
    if (loc === undefined || orig === undefined) {
      throw new ToolError({ message: `Browser tool unavailable: ${toolId}` });
    }

    const session = await ctx.session.get({ sessionID: String(toolCtx.sessionID) });
    if (session.parentID === undefined) {
      // Root session: 100% transparent passthrough without wrapping/catching errors.
      return await orig.execute(input, toolCtx);
    }

    const lineage = await this.resolveSessionLineage(ctx, String(session.id));
    const caller: NativeCaller = {
      kind: "native",
      ownerId: `native:${String(session.id)}`,
      ownerLabel: formatNativeOwnerLabel(String(session.id), session.title),
      parentSessionID: String(session.parentID),
      rootSessionID: String(lineage.rootSession.id),
      rootSession: lineage.rootSession,
      ancestorOwnerIds: lineage.ancestorOwnerIds,
      ancestorSessionIds: lineage.ancestorSessionIds,
      toolCtx,
    };
    return this.executeIsolated(loc, caller, toolId, input, toolCtx.signal);
  }

  async executeForAcp(token: string, mcpToolName: string, rawArgs: unknown, signal: AbortSignal): Promise<ToolResult> {
    const entry = this.store.lookupToken(token);
    if (entry === null) {
      throw new Error("unauthenticated");
    }
    if (entry.state !== "active") {
      throw new Error("browser_not_ready");
    }
    const { delegation } = entry;
    const loc = this.locations.get(delegation.locationCtx);
    if (loc === undefined) {
      throw new ToolError({ message: "Browser location is no longer active." });
    }

    const toolId = `browser_${mcpToolName}`;
    const orig = loc.originalTools.get(toolId);
    if (orig === undefined) {
      throw new UnknownBrowserMcpToolError(mcpToolName);
    }

    let decodedInput: unknown;
    try {
      decodedInput = await decodeToolInput(orig.info.input, rawArgs);
    } catch (error) {
      throw new ToolError({
        message: `Invalid arguments for browser.${mcpToolName}: ${errorMessage(error)}`,
        error,
      });
    }

    const rootSession = await loc.ctx.session.get({ sessionID: delegation.rootSessionID });
    const caller: AcpCaller = {
      kind: "acp",
      ownerId: delegation.ownerId,
      ownerLabel: formatAcpOwnerLabel(delegation.taskId, delegation.agent, delegation.title),
      parentSessionID: delegation.parentSessionID,
      rootSessionID: delegation.rootSessionID,
      rootSession,
      ancestorOwnerIds: delegation.ancestorOwnerIds,
      ancestorSessionIds: delegation.ancestorSessionIds,
    };

    return this.executeIsolated(loc, caller, toolId, decodedInput, signal);
  }

  private async validateLocalFileInput(
    loc: LocationState,
    caller: BrowserCaller,
    rawFileInput: string,
    entryName: "tabs.open" | "navigate",
  ): Promise<void> {
    const directory = String(loc.ctx.location.directory);
    const resolvedPath = resolvePreviewFilePath(directory, rawFileInput, caller.rootSessionID);

    if (!isHtmlFilePath(resolvedPath)) {
      const hint =
        entryName === "tabs.open"
          ? "Subagent browser tabs only support HTML workspace files (.html/.htm). Use file read tools instead of browser.tabs.open({ path }) for non-HTML files."
          : "browser.navigate only supports HTML workspace files (.html/.htm). Use file read tools for non-HTML files.";
      throw new ToolError({ metadata: { code: "not_html" }, message: hint });
    }

    if (caller.kind === "native") {
      await assertNativeReadPermission(loc.ctx, caller.toolCtx, [resolvedPath], { allowMissing: true });
    } else {
      await assertAcpWorkspaceContainment(loc.ctx, [resolvedPath], { allowMissing: true });
    }
  }

  private async validateUploadPaths(
    loc: LocationState,
    caller: BrowserCaller,
    rawPaths: readonly string[],
  ): Promise<void> {
    const directory = String(loc.ctx.location.directory);
    const resolvedPaths = rawPaths.map((p) => resolveUploadPath(directory, p));
    if (caller.kind === "native") {
      await assertNativeReadPermission(loc.ctx, caller.toolCtx, resolvedPaths, { allowMissing: false });
    } else {
      await assertAcpWorkspaceContainment(loc.ctx, resolvedPaths, { allowMissing: false });
    }
  }

  private async filterBrowserState(loc: LocationState, caller: BrowserCaller, result: ToolResult): Promise<ToolResult> {
    const output = result.output;
    if (!isRecord(output)) return result;

    const rawTabs = Array.isArray(output.tabs) ? output.tabs : [];
    const storedForRoot = await this.store.listForRoot(loc.ctx, caller.rootSessionID);
    const visibleIds = new Set(
      storedForRoot.filter((record) => canAccess(caller, record)).map((record) => record.tabID),
    );

    const visibleTabs = rawTabs.filter((tab) => isRecord(tab) && typeof tab.id === "string" && visibleIds.has(tab.id));
    const rawFocused = output.focusedTabID;
    const focusedTabID = typeof rawFocused === "string" && visibleIds.has(rawFocused) ? rawFocused : null;

    const { content: _unfilteredContent, ...rest } = result;
    return {
      ...rest,
      output: {
        ...output,
        tabs: visibleTabs,
        focusedTabID,
      },
    };
  }

  private async executeIsolated(
    loc: LocationState,
    caller: BrowserCaller,
    toolId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const orig = loc.originalTools.get(toolId);
    if (orig === undefined) {
      throw new ToolError({ message: `Browser tool unavailable: ${toolId}` });
    }

    const args = isRecord(input) ? input : {};
    const makeRootCtx = (callID?: string) =>
      this.buildSyntheticRootContext(caller.rootSession, {
        callID,
        fallbackAgent: caller.kind === "native" ? String(caller.toolCtx.agent) : undefined,
        messageID: caller.kind === "native" ? String(caller.toolCtx.messageID) : undefined,
        signal,
        progress: caller.kind === "native" ? caller.toolCtx.progress : undefined,
      });

    if (toolId === "browser_tabs_list") {
      const result = await orig.execute(args, makeRootCtx());
      if (isRecord(result.output) && result.output.connected === false) {
        return result;
      }
      const rawTabs = isRecord(result.output) && Array.isArray(result.output.tabs) ? result.output.tabs : [];
      const liveTabIds = new Set<string>();
      for (const tab of rawTabs) {
        if (isRecord(tab) && typeof tab.id === "string") liveTabIds.add(tab.id);
      }
      const removed = await this.store.reconcileWithLiveTabs(loc.ctx, caller.rootSessionID, liveTabIds);
      if (removed.length > 0) {
        if (
          loc.activeTraceOwner !== undefined &&
          loc.activeTraceOwner.rootSessionID === caller.rootSessionID &&
          removed.some((r) => r.tabID === loc.activeTraceOwner?.tabID)
        ) {
          loc.activeTraceOwner = undefined;
        }
        const affectedAncestors = removed.flatMap((r) => r.ancestorSessionIds);
        await this.notifier.syncAncestorNotifications(loc.ctx, this.store, caller.rootSessionID, affectedAncestors);
      }
      return this.filterBrowserState(loc, caller, result);
    }

    if (toolId === "browser_tabs_open") {
      const urlArg = typeof args.url === "string" ? args.url : undefined;
      const pathArg = typeof args.path === "string" ? args.path : undefined;
      if (urlArg !== undefined && pathArg !== undefined) {
        throw new ToolError({
          message:
            "browser.tabs.open takes url or path, not both. Pass url for a web address, or path for a workspace file.",
        });
      }

      const rawTarget = (pathArg ?? urlArg)?.trim() ?? "";
      const isFileRef = pathArg !== undefined || /^(?:file|workspace):/i.test(rawTarget);
      if (isFileRef) {
        await this.validateLocalFileInput(loc, caller, pathArg ?? urlArg ?? "", "tabs.open");
      }

      const origNavigate = loc.originalTools.get("browser_navigate");
      const origTabsClose = loc.originalTools.get("browser_tabs_close");
      if ((urlArg !== undefined || pathArg !== undefined) && origNavigate === undefined) {
        throw new ToolError({ message: "Browser tool unavailable: browser_navigate" });
      }

      // Always open a blank tab first so Desktop never deduplicates against another session's tab.
      const focus = typeof args.focus === "boolean" ? args.focus : false;
      const blankResult = await orig.execute({ focus }, makeRootCtx());
      const blankOutput = blankResult.output;
      if (!isRecord(blankOutput) || typeof blankOutput.id !== "string") {
        throw new ToolError({ message: "Browser did not return a tab ID for the opened tab." });
      }

      const tabID = blankOutput.id;
      const now = Date.now();
      const record: StoredTabRecord = {
        tabID,
        ownerId: caller.ownerId,
        kind: caller.kind,
        ownerLabel: caller.ownerLabel,
        parentSessionID: caller.parentSessionID,
        rootSessionID: caller.rootSessionID,
        ancestorOwnerIds: [...caller.ancestorOwnerIds],
        ancestorSessionIds: [...caller.ancestorSessionIds],
        url: typeof blankOutput.url === "string" ? blankOutput.url : "about:blank",
        title: typeof blankOutput.title === "string" ? blankOutput.title : "",
        openedAt: now,
        updatedAt: now,
      };
      await this.store.put(loc.ctx, record);

      if (urlArg !== undefined || pathArg !== undefined) {
        const navInput = pathArg !== undefined ? { tabID, path: pathArg } : { tabID, url: urlArg };
        try {
          const navResult = await origNavigate!.execute(navInput, makeRootCtx());
          const navOutput = navResult.output;
          const updatedRecord: StoredTabRecord = {
            ...record,
            url: isRecord(navOutput) && typeof navOutput.url === "string" ? navOutput.url : record.url,
            title: isRecord(navOutput) && typeof navOutput.title === "string" ? navOutput.title : record.title,
            updatedAt: Date.now(),
          };
          await this.store.put(loc.ctx, updatedRecord);
          await this.notifier.syncAncestorNotifications(
            loc.ctx,
            this.store,
            caller.rootSessionID,
            caller.ancestorSessionIds,
          );
          return navResult;
        } catch (error) {
          if (origTabsClose !== undefined) {
            // Use a fresh non-aborted context so rollback closes the blank tab even when navigate was cancelled.
            const rollbackCtx = this.buildSyntheticRootContext(caller.rootSession, {
              fallbackAgent: caller.kind === "native" ? String(caller.toolCtx.agent) : undefined,
            });
            await origTabsClose.execute({ tabID }, rollbackCtx).catch(() => {});
          }
          await this.store.remove(loc.ctx, caller.rootSessionID, tabID).catch(() => {});
          throw error;
        }
      }

      await this.notifier.syncAncestorNotifications(
        loc.ctx,
        this.store,
        caller.rootSessionID,
        caller.ancestorSessionIds,
      );
      return blankResult;
    }

    if (toolId === "browser_tabs_close") {
      const tabID = typeof args.tabID === "string" ? args.tabID : undefined;
      const stored = tabID === undefined ? undefined : await this.store.get(loc.ctx, caller.rootSessionID, tabID);
      if (stored === undefined || !canAccess(caller, stored)) {
        throw new ToolError({ message: TAB_ACCESS_DENIED_MESSAGE });
      }

      const result = await orig.execute(args, makeRootCtx());
      await this.store.remove(loc.ctx, caller.rootSessionID, stored.tabID);

      if (
        loc.activeTraceOwner !== undefined &&
        loc.activeTraceOwner.tabID === stored.tabID &&
        loc.activeTraceOwner.rootSessionID === caller.rootSessionID
      ) {
        loc.activeTraceOwner = undefined;
      }

      const affectedAncestors = new Set<string>(stored.ancestorSessionIds);
      if (isRecord(result.output) && Array.isArray(result.output.tabs)) {
        const liveIds = new Set<string>();
        for (const tab of result.output.tabs) {
          if (isRecord(tab) && typeof tab.id === "string") liveIds.add(tab.id);
        }
        const alsoRemoved = await this.store.reconcileWithLiveTabs(loc.ctx, caller.rootSessionID, liveIds);
        for (const item of alsoRemoved) {
          for (const ancestorID of item.ancestorSessionIds) affectedAncestors.add(ancestorID);
        }
      }

      await this.notifier.syncAncestorNotifications(
        loc.ctx,
        this.store,
        caller.rootSessionID,
        Array.from(affectedAncestors),
      );
      return this.filterBrowserState(loc, caller, result);
    }

    // All remaining 38 tabID-targeted browser tools.
    const tabID = typeof args.tabID === "string" ? args.tabID : undefined;
    const stored = tabID === undefined ? undefined : await this.store.get(loc.ctx, caller.rootSessionID, tabID);
    if (stored === undefined || !canAccess(caller, stored)) {
      throw new ToolError({ message: TAB_ACCESS_DENIED_MESSAGE });
    }

    if (toolId === "browser_files_upload" || toolId === "browser_files_drop") {
      const rawPaths = Array.isArray(args.paths)
        ? args.paths.filter((item): item is string => typeof item === "string")
        : [];
      if (rawPaths.length > 0) {
        await this.validateUploadPaths(loc, caller, rawPaths);
      }
    }

    if (toolId === "browser_navigate") {
      const pathArg = typeof args.path === "string" ? args.path : undefined;
      const urlArg = typeof args.url === "string" ? args.url : undefined;
      const rawTarget = (pathArg ?? urlArg)?.trim() ?? "";
      if (pathArg !== undefined || /^(?:file|workspace):/i.test(rawTarget)) {
        await this.validateLocalFileInput(loc, caller, pathArg ?? urlArg ?? "", "navigate");
      }
    }

    let traceClaim: ActiveTraceOwner | undefined;
    if (toolId === "browser_trace_start") {
      const existing = loc.activeTraceOwner;
      if (
        existing !== undefined &&
        existing.ownerId !== caller.ownerId &&
        Date.now() - existing.startedAt < TRACE_OWNER_TTL_MS
      ) {
        throw new ToolError({
          metadata: { code: "trace_busy" },
          message: `Another browser performance trace is currently active (started by ${existing.ownerLabel} on tab ${existing.tabID}). Wait for it to finish before starting a new trace.`,
        });
      }
      traceClaim = {
        ownerId: caller.ownerId,
        ownerLabel: caller.ownerLabel,
        tabID: stored.tabID,
        rootSessionID: caller.rootSessionID,
        startedAt: Date.now(),
      };
      loc.activeTraceOwner = traceClaim;
    }

    const releaseScreenshot =
      toolId === "browser_screenshot" ? await this.screenshotSemaphore.acquire(signal) : undefined;

    const syntheticCallID = `call_browser_${randomUUID()}`;
    const isExportTool = EXPORT_TOOLS.has(toolId);
    if (isExportTool) {
      loc.inFlightExports.set(syntheticCallID, {
        rootSessionID: caller.rootSessionID,
        expectedHash: sha256Hex(caller.rootSessionID),
      });
    }

    try {
      const result = await orig.execute(args, makeRootCtx(syntheticCallID));

      if (toolId === "browser_trace_stop") {
        if (
          loc.activeTraceOwner !== undefined &&
          loc.activeTraceOwner.rootSessionID === caller.rootSessionID &&
          (loc.activeTraceOwner.tabID === stored.tabID || loc.activeTraceOwner.ownerId === caller.ownerId)
        ) {
          loc.activeTraceOwner = undefined;
        }
      }

      if (NAVIGATION_TOOLS.has(toolId) && isRecord(result.output)) {
        const nextUrl = typeof result.output.url === "string" ? result.output.url : stored.url;
        const nextTitle = typeof result.output.title === "string" ? result.output.title : stored.title;
        if (nextUrl !== stored.url || nextTitle !== stored.title) {
          await this.store.put(loc.ctx, {
            ...stored,
            url: nextUrl,
            title: nextTitle,
            updatedAt: Date.now(),
          });
          await this.notifier.syncAncestorNotifications(
            loc.ctx,
            this.store,
            caller.rootSessionID,
            stored.ancestorSessionIds,
          );
        }
      }

      return result;
    } catch (error) {
      if (traceClaim !== undefined && loc.activeTraceOwner === traceClaim) {
        loc.activeTraceOwner = undefined;
      }
      throw error;
    } finally {
      if (isExportTool) {
        loc.inFlightExports.delete(syntheticCallID);
      }
      releaseScreenshot?.();
    }
  }
}
