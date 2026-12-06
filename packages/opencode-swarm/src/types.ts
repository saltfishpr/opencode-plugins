export const SWARM_TOOL_NAMES = ["swarm", "post_message", "read_board", "swarm_wait"] as const;
export type SwarmToolName = (typeof SWARM_TOOL_NAMES)[number];

export const SWARM_INSTRUCTION_KEY = "swarm/roster";
export const SWARM_STORAGE_PREFIX = "swarm/v1/";

export type MemberRole = "coordinator" | "worker";
export type WorkerState = "working" | "waiting" | "stopped" | "killed";
export type WorkspaceMode = "inherit" | "worktree";

export interface ModelSpec {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface PendingPermission {
  readonly id: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly message?: string;
  readonly askedAt: number;
}

export interface ParkState {
  readonly since: number;
  readonly mentionsOnly: boolean;
  readonly parkedAt: number;
}

export interface WorkerWorktree {
  readonly directory: string;
  readonly projectID: string;
  readonly branch?: string;
}

export interface MemberRecord {
  readonly name: string;
  readonly role: MemberRole;
  readonly sessionID: string;
  readonly owner: string;
  state: WorkerState;
  model?: ModelSpec;
  agent?: string;
  readonly workspace: WorkspaceMode;
  worktree?: WorkerWorktree;
  lastReadSeq: number;
  lastWakeSeq: number;
  parked?: ParkState;
  lastPostSeq?: number;
  lastError?: string;
  pendingPermissions: PendingPermission[];
  readonly createdAt: number;
  updatedAt: number;
}

export type BoardMessageKind = "message" | "brief" | "system";

export interface BoardMessage {
  readonly seq: number;
  readonly agent: string;
  readonly text: string;
  readonly time: string;
  readonly kind: BoardMessageKind;
  readonly mentions: readonly string[];
}

export interface SwarmRecord {
  readonly version: 1;
  readonly id: string;
  readonly coordinatorSessionID: string;
  readonly directory: string;
  title?: string;
  readonly createdAt: number;
  updatedAt: number;
  lastBoardActivityAt: number;
  lastStallNotifiedAt?: number;
  head: number;
  readonly members: Record<string, MemberRecord>;
  readonly messages: BoardMessage[];
}

const WORKER_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Returns an error message if the worker name is invalid, or null if valid. */
export function validateWorkerName(name: string): string | null {
  if (!WORKER_NAME_REGEX.test(name)) {
    return "Worker name must be lowercase, start with a letter or digit, and be 1-24 characters of a-z, 0-9, -, _.";
  }
  if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
    return `Worker name "${name}" is reserved.`;
  }
  return null;
}

/**
 * Extracts deduplicated lowercase @mentions from message text while ignoring
 * fenced code blocks and inline backtick-quoted spans.
 */
export function parseMentions(text: string): string[] {
  const withoutFences = text.replace(/```[\s\S]*?```/g, " ");
  const withoutInlineCode = withoutFences.replace(/`[^`\n]*`/g, " ");

  const found = new Set<string>();
  const regex = /(?:^|[^a-zA-Z0-9_.-])@([a-z0-9][a-z0-9_-]{0,23})(?=$|[^a-zA-Z0-9_-])/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(withoutInlineCode)) !== null) {
    const token = match[1]?.toLowerCase();
    if (token) {
      found.add(token);
    }
  }
  return [...found];
}

/**
 * Parses a model specification from either `"providerID/modelID"` (with optional
 * `:variant` suffix) or a structured `{ providerID, id, variant? }` object.
 */
export function parseModelInput(input: string | ModelSpec): ModelSpec | null {
  if (typeof input === "object" && input !== null) {
    const providerID = input.providerID.trim();
    const id = input.id.trim();
    const variant = input.variant?.trim();
    if (!providerID || !id) {
      return null;
    }
    return variant ? { providerID, id, variant } : { providerID, id };
  }

  const trimmed = input.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    return null;
  }

  const providerID = trimmed.slice(0, slashIndex).trim();
  const rest = trimmed.slice(slashIndex + 1).trim();
  if (!providerID || !rest) {
    return null;
  }

  const colonIndex = rest.indexOf(":");
  if (colonIndex > 0 && colonIndex < rest.length - 1) {
    const id = rest.slice(0, colonIndex).trim();
    const variant = rest.slice(colonIndex + 1).trim();
    if (id && variant) {
      return { providerID, id, variant };
    }
  }

  return { providerID, id: rest };
}

export function formatModel(model: ModelSpec | undefined): string {
  if (!model) {
    return "(default)";
  }
  return model.variant ? `${model.providerID}/${model.id}:${model.variant}` : `${model.providerID}/${model.id}`;
}

export function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString().replace("T", " ").slice(0, 19);
}

export function messageMatchesMember(message: BoardMessage, memberName: string): boolean {
  if (message.agent === memberName) {
    return false;
  }
  return message.mentions.includes("all") || message.mentions.includes(memberName);
}
