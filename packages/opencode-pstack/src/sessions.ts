import type { Plugin } from "@opencode/plugin";

import { logWarn } from "./log.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PARENT_DEPTH = 32;
const DEFAULT_DAYS = 14;
const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_MAX_MESSAGES = 50;
const DEFAULT_MAX_PART_CHARS = 20_000;
const DEFAULT_MAX_CHARS = 120_000;

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type SessionMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;
type SessionMessage = SessionMessages[number];

type TruncatedText = {
  readonly text: string;
  readonly truncated: true;
  readonly original_chars: number;
};

type TruncatedJson = {
  readonly json: string;
  readonly truncated: true;
  readonly original_chars: number;
};

export interface ListSessionsInput {
  readonly parent_session_id?: string;
  readonly days?: number;
  readonly search?: string;
  readonly limit?: number;
}

export interface ReadSessionInput {
  readonly session_id?: string;
  readonly offset?: number;
  readonly max_messages?: number;
  readonly max_part_chars?: number;
  readonly max_chars?: number;
}

function isGlobalProject(projectID: string): boolean {
  return projectID === "global";
}

function truncateText(text: string, maxChars: number): string | TruncatedText {
  if (text.length <= maxChars) return text;
  return {
    text: text.slice(0, maxChars),
    truncated: true,
    original_chars: text.length,
  };
}

function wasTruncated(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { truncated?: unknown }).truncated === true;
}

function truncateJson(value: unknown, maxChars: number): unknown | TruncatedJson {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    logWarn(`could not serialize tool input: ${error instanceof Error ? error.message : String(error)}`);
    return { truncated: true, original_chars: 0, json: "[unserializable]" };
  }
  if (serialized === undefined) return null;
  if (serialized.length <= maxChars) return value;
  return {
    json: serialized.slice(0, maxChars),
    truncated: true,
    original_chars: serialized.length,
  };
}

function formatModel(model: SessionInfo["model"]): string | null {
  if (model === undefined) return null;
  return `${model.providerID}/${model.id}${model.variant !== undefined ? `#${model.variant}` : ""}`;
}

function formatTimestamp(time: number): string {
  return new Date(time).toISOString();
}

function formatSessionSummary(session: SessionInfo): Record<string, unknown> {
  return {
    session_id: session.id,
    parent_session_id: session.parentID ?? null,
    title: session.title ?? "(untitled)",
    directory: session.location.directory,
    agent: session.agent ?? null,
    model: formatModel(session.model),
    outcome: session.outcome ?? null,
    created_at: formatTimestamp(session.time.created),
    updated_at: formatTimestamp(session.time.updated),
  };
}

async function sessionBelongsToWorkspace(
  ctx: Plugin.Context,
  session: SessionInfo,
  currentProjectID: string,
  currentDirectory: string,
): Promise<boolean> {
  if (session.projectID !== currentProjectID) return false;
  if (!isGlobalProject(currentProjectID)) return true;

  const visited = new Set<string>();
  let cursor: SessionInfo | undefined = session;
  for (let depth = 0; cursor !== undefined && depth < MAX_PARENT_DEPTH; depth += 1) {
    if (visited.has(cursor.id)) return false;
    visited.add(cursor.id);
    if (cursor.projectID !== currentProjectID) return false;
    if (cursor.location.directory === currentDirectory) return true;
    const parentID = cursor.parentID;
    if (parentID === undefined) return false;
    try {
      cursor = await ctx.session.get({ sessionID: parentID });
    } catch {
      return false;
    }
  }
  return false;
}

async function requireWorkspaceSession(
  ctx: Plugin.Context,
  sessionID: string,
  currentProjectID: string,
  currentDirectory: string,
): Promise<SessionInfo> {
  const session = await ctx.session.get({ sessionID });
  const allowed = await sessionBelongsToWorkspace(ctx, session, currentProjectID, currentDirectory);
  if (!allowed) {
    throw new Error(`Session "${sessionID}" does not belong to the current workspace/project.`);
  }
  return session;
}

export async function listPstackSessions(
  ctx: Plugin.Context,
  currentSessionID: string,
  input: ListSessionsInput,
): Promise<Record<string, unknown>> {
  const currentProjectID = ctx.location.project.id;
  const currentDirectory = ctx.location.directory;
  const days = input.days ?? DEFAULT_DAYS;
  const limit = input.limit ?? DEFAULT_LIST_LIMIT;
  const cutoff = Date.now() - days * DAY_MS;
  const search = input.search?.trim();

  const parentID = input.parent_session_id?.trim();
  if (parentID !== undefined && parentID.length > 0) {
    const parent = await requireWorkspaceSession(ctx, parentID, currentProjectID, currentDirectory);
    const response = await ctx.session.list({
      project: currentProjectID,
      parentID: parent.id,
      order: "desc",
      limit: Math.min(limit * 2, 100),
      ...(search !== undefined && search.length > 0 ? { search } : {}),
    });

    const sessions = response.data
      .filter((session) => {
        if (session.parentID !== parent.id) return false;
        if (session.projectID !== currentProjectID) return false;
        return session.time.updated >= cutoff;
      })
      .slice(0, limit)
      .map(formatSessionSummary);

    return {
      project_id: currentProjectID,
      directory: currentDirectory,
      current_session_id: currentSessionID,
      parent_session_id: parent.id,
      days,
      count: sessions.length,
      sessions,
    };
  }

  const response = await ctx.session.list({
    project: currentProjectID,
    ...(isGlobalProject(currentProjectID) ? { directory: currentDirectory } : {}),
    parentID: null,
    order: "desc",
    limit: Math.min(limit * 2, 100),
    ...(search !== undefined && search.length > 0 ? { search } : {}),
  });

  const sessions = response.data
    .filter((session) => {
      if (session.parentID !== undefined) return false;
      if (session.projectID !== currentProjectID) return false;
      if (isGlobalProject(currentProjectID) && session.location.directory !== currentDirectory) return false;
      return session.time.updated >= cutoff;
    })
    .slice(0, limit)
    .map(formatSessionSummary);

  return {
    project_id: currentProjectID,
    directory: currentDirectory,
    current_session_id: currentSessionID,
    days,
    count: sessions.length,
    sessions,
  };
}

interface ErrorInfoLike {
  readonly type: string;
  readonly message: string;
  readonly status?: number;
  readonly response?: { readonly body: string };
  readonly retryAfterMs?: number;
}

function formatError(
  error: ErrorInfoLike,
  maxPartChars: number,
): {
  readonly value: Record<string, unknown>;
  readonly truncated: boolean;
} {
  const message = truncateText(error.message, maxPartChars);
  const responseBody = error.response !== undefined ? truncateText(error.response.body, maxPartChars) : undefined;
  return {
    value: {
      type: error.type,
      message,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(responseBody !== undefined ? { response_body: responseBody } : {}),
      ...(error.retryAfterMs !== undefined ? { retry_after_ms: error.retryAfterMs } : {}),
    },
    truncated: wasTruncated(message) || wasTruncated(responseBody),
  };
}

function formatToolContent(
  content: ReadonlyArray<
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string | null }
  >,
  maxPartChars: number,
): { readonly value: Array<Record<string, unknown>>; readonly truncated: boolean } {
  let truncated = false;
  const value = content.map((part) => {
    if (part.type === "text") {
      const text = truncateText(part.text, maxPartChars);
      truncated ||= wasTruncated(text);
      return { type: "text", text };
    }
    return {
      type: "file",
      uri: part.uri,
      mime: part.mime,
      ...(part.name !== undefined && part.name !== null ? { name: part.name } : {}),
    };
  });
  return { value, truncated };
}

function formatAssistantContent(
  part: Extract<SessionMessage, { readonly type: "assistant" }>["content"][number],
  maxPartChars: number,
): { readonly value: Record<string, unknown> | undefined; readonly truncated: boolean } {
  if (part.type === "text") {
    const text = truncateText(part.text, maxPartChars);
    return { value: { type: "text", text }, truncated: wasTruncated(text) };
  }
  if (part.type === "reasoning") {
    return { value: undefined, truncated: false };
  }

  const state = part.state;
  const input =
    state.status === "streaming" ? truncateText(state.input, maxPartChars) : truncateJson(state.input, maxPartChars);
  let truncated = wasTruncated(input);
  let output: Array<Record<string, unknown>> | undefined;
  let error: Record<string, unknown> | undefined;

  if (state.status === "completed") {
    const formatted = formatToolContent(state.content, maxPartChars);
    output = formatted.value;
    truncated ||= formatted.truncated;
  } else if (state.status === "error") {
    const formattedError = formatError(state.error, maxPartChars);
    error = formattedError.value;
    truncated ||= formattedError.truncated;
    if (state.content !== undefined) {
      const formatted = formatToolContent(state.content, maxPartChars);
      output = formatted.value;
      truncated ||= formatted.truncated;
    }
  }

  return {
    value: {
      type: "tool",
      id: part.id,
      name: part.name,
      status: state.status,
      ...(part.executed !== undefined ? { executed: part.executed } : {}),
      input,
      ...(output !== undefined ? { output } : {}),
      ...(error !== undefined ? { error } : {}),
      time: {
        created: formatTimestamp(part.time.created),
        ...(part.time.ran !== undefined ? { ran: formatTimestamp(part.time.ran) } : {}),
        ...(part.time.completed !== undefined ? { completed: formatTimestamp(part.time.completed) } : {}),
      },
    },
    truncated,
  };
}

function formatMessage(
  message: SessionMessage,
  maxPartChars: number,
): { readonly value: Record<string, unknown>; readonly truncated: boolean } {
  const base = {
    type: message.type,
    id: message.id,
    at: formatTimestamp(message.time.created),
  };

  switch (message.type) {
    case "user": {
      const text = truncateText(message.text, maxPartChars);
      const files = message.files?.map((file) => ({
        name: file.name ?? null,
        mime: file.mime,
        source: file.source.type === "uri" ? { type: "uri", uri: file.source.uri } : { type: "inline" },
        ...(file.description !== undefined ? { description: file.description } : {}),
      }));
      return {
        value: {
          ...base,
          text,
          ...(files !== undefined && files.length > 0 ? { files } : {}),
          ...(message.agents !== undefined && message.agents.length > 0
            ? { agents: message.agents.map((agent) => agent.name) }
            : {}),
          ...(message.skills !== undefined && message.skills.length > 0
            ? { skills: message.skills.map((skill) => ({ id: skill.id, name: skill.name })) }
            : {}),
        },
        truncated: wasTruncated(text),
      };
    }

    case "assistant": {
      let truncated = false;
      const content: Array<Record<string, unknown>> = [];
      for (const part of message.content) {
        const formatted = formatAssistantContent(part, maxPartChars);
        truncated ||= formatted.truncated;
        if (formatted.value !== undefined) content.push(formatted.value);
      }
      const error = message.error !== undefined ? formatError(message.error, maxPartChars) : undefined;
      if (error !== undefined) truncated ||= error.truncated;
      return {
        value: {
          ...base,
          agent: message.agent,
          model: formatModel(message.model),
          content,
          ...(error !== undefined ? { error: error.value } : {}),
        },
        truncated,
      };
    }

    case "skill": {
      const text = truncateText(message.text, maxPartChars);
      return {
        value: {
          ...base,
          skill: message.skill,
          name: message.name,
          text,
        },
        truncated: wasTruncated(text),
      };
    }

    case "shell": {
      const output = message.output !== undefined ? truncateText(message.output.output, maxPartChars) : undefined;
      return {
        value: {
          ...base,
          command: message.command,
          status: message.status,
          ...(message.exit !== undefined ? { exit: message.exit } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(message.output !== undefined
            ? {
                output_size: message.output.size,
                output_truncated_by_source: message.output.truncated,
              }
            : {}),
          ...(message.time.completed !== undefined ? { completed: formatTimestamp(message.time.completed) } : {}),
        },
        truncated: wasTruncated(output),
      };
    }

    case "system":
    case "synthetic": {
      const text = truncateText(message.text, maxPartChars);
      return {
        value: {
          ...base,
          ...(message.description !== undefined ? { description: message.description } : {}),
          text,
        },
        truncated: wasTruncated(text),
      };
    }

    case "compaction": {
      const summary = "summary" in message ? truncateText(message.summary, maxPartChars) : undefined;
      const error = "error" in message ? formatError(message.error, maxPartChars) : undefined;
      return {
        value: {
          ...base,
          status: message.status,
          reason: message.reason,
          ...(summary !== undefined ? { summary } : {}),
          ...(error !== undefined ? { error: error.value } : {}),
          ...("model" in message && message.model !== undefined ? { model: formatModel(message.model) } : {}),
        },
        truncated: wasTruncated(summary) || error?.truncated === true,
      };
    }

    case "agent-switched":
      return {
        value: {
          ...base,
          agent: message.agent,
          previous: message.previous ?? null,
        },
        truncated: false,
      };

    case "model-switched":
      return {
        value: {
          ...base,
          model: formatModel(message.model),
          previous: message.previous !== undefined ? formatModel(message.previous) : null,
        },
        truncated: false,
      };

    case "location-switched": {
      const previous = message.previous;
      return {
        value: {
          ...base,
          directory: message.location.directory,
          project_id: message.projectID ?? null,
          ...(message.subpath !== undefined ? { subpath: message.subpath } : {}),
          previous:
            previous !== undefined && previous !== null
              ? {
                  directory: previous.location?.directory ?? null,
                  project_id: previous.projectID ?? null,
                  ...(previous.subpath !== undefined ? { subpath: previous.subpath } : {}),
                }
              : null,
        },
        truncated: false,
      };
    }

    case "idle": {
      const error = message.error !== undefined ? formatError(message.error, maxPartChars) : undefined;
      return {
        value: {
          ...base,
          outcome: message.outcome,
          ...(error !== undefined ? { error: error.value } : {}),
        },
        truncated: error?.truncated === true,
      };
    }

    default:
      return { value: base, truncated: false };
  }
}

export async function readPstackSession(
  ctx: Plugin.Context,
  currentSessionID: string,
  input: ReadSessionInput,
): Promise<Record<string, unknown>> {
  const currentProjectID = ctx.location.project.id;
  const currentDirectory = ctx.location.directory;
  const requestedSessionID = input.session_id?.trim();
  const sessionID =
    requestedSessionID !== undefined && requestedSessionID.length > 0 ? requestedSessionID : currentSessionID;
  const session = await requireWorkspaceSession(ctx, sessionID, currentProjectID, currentDirectory);

  const messages = await ctx.session.context({ sessionID });
  const maxMessages = input.max_messages ?? DEFAULT_MAX_MESSAGES;
  const maxPartChars = input.max_part_chars ?? DEFAULT_MAX_PART_CHARS;
  const maxChars = input.max_chars ?? DEFAULT_MAX_CHARS;
  const totalMessages = messages.length;
  const startOffset =
    input.offset !== undefined
      ? Math.min(Math.max(0, input.offset), totalMessages)
      : Math.max(0, totalMessages - maxMessages);
  const candidateEnd = Math.min(totalMessages, startOffset + maxMessages);

  const outputMessages: Array<Record<string, unknown>> = [];
  let usedChars = 0;
  let endOffset = startOffset;
  let truncated = false;

  for (let index = startOffset; index < candidateEnd; index += 1) {
    const formatted = formatMessage(messages[index]!, maxPartChars);
    const serializedLength = JSON.stringify(formatted.value).length;
    if (outputMessages.length > 0 && usedChars + serializedLength > maxChars) {
      truncated = true;
      break;
    }
    outputMessages.push(formatted.value);
    if (formatted.truncated) truncated = true;
    usedChars += serializedLength;
    endOffset = index + 1;
  }

  if (endOffset < candidateEnd) truncated = true;

  const olderOffset = startOffset > 0 ? Math.max(0, startOffset - maxMessages) : null;
  const newerOffset = endOffset < totalMessages ? endOffset : null;

  return {
    session: formatSessionSummary(session),
    pagination: {
      start_offset: startOffset,
      end_offset: endOffset,
      total_messages: totalMessages,
      older_offset: olderOffset,
      newer_offset: newerOffset,
    },
    truncated,
    messages: outputMessages,
  };
}
