import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  ElicitationPropertySchema,
  ElicitationSchema,
} from "@agentclientprotocol/sdk";
import { deferred, type Deferred } from "../async.js";
import { logInfo, logWarn } from "../log.js";
import type { ElicitationField, ElicitationRequestView } from "../rpc.js";
import type { TurnContext } from "./reverse-requests.js";

export interface ElicitationEmitter {
  request(view: ElicitationRequestView): void;
  cancelled(event: { requestID: string; sessionID: string; formID: string }): void;
}

interface Pending {
  readonly view: ElicitationRequestView;
  readonly answer: Deferred<CreateElicitationResponse>;
}

/**
 * Turns ACP form elicitations into session-owned pending requests.
 *
 * The server mints the form id and emits only the head request for each
 * session. A Desktop window creates the native `mcp-elicitation` form. The
 * request is settled by a host form event, a GUI reconciliation call, turn
 * abort, session deletion, or plugin shutdown; no window owns it.
 */
export class ElicitationBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly queues = new Map<string, string[]>();
  private emitter: ElicitationEmitter | undefined;
  private closed = false;

  constructor(private readonly directory: string) {}

  setEmitter(emitter: ElicitationEmitter): void {
    this.emitter = emitter;
  }

  async request(params: CreateElicitationRequest, turn: TurnContext): Promise<CreateElicitationResponse> {
    if (this.closed || turn.signal.aborted) return { action: "cancel" };
    if (params.mode !== "form") return { action: "decline" };

    const schema = (params as { requestedSchema?: ElicitationSchema }).requestedSchema;
    if (schema === undefined) return { action: "decline" };

    let fields: ElicitationField[];
    try {
      fields = toFormFields(schema);
    } catch (error) {
      logWarn("acp", `declined an elicitation: ${messageOf(error)}`);
      return { action: "decline" };
    }
    if (fields.length === 0) {
      if (schema.properties !== undefined && Object.keys(schema.properties).length === 0) {
        return { action: "accept", content: {} };
      }
      logWarn("acp", "declined an elicitation with no representable fields");
      return { action: "decline" };
    }

    const requestID = crypto.randomUUID();
    const formID = `frm_acp_${crypto.randomUUID()}`;
    const message = params.message.trim();
    const form = params as { toolCallId?: unknown };
    const view: ElicitationRequestView = {
      requestID,
      formID,
      sessionID: turn.sessionID,
      directory: this.directory,
      agentID: turn.agentID,
      agentName: turn.agentName,
      ...(turn.taskID === undefined ? {} : { taskID: turn.taskID }),
      ...(turn.taskName === undefined ? {} : { taskName: turn.taskName }),
      ...(message.length === 0 ? {} : { message }),
      fields,
      ...(typeof form.toolCallId === "string" && form.toolCallId.length > 0 ? { toolCallID: form.toolCallId } : {}),
    };

    const answer = deferred<CreateElicitationResponse>();
    const pending: Pending = { view, answer };
    this.pending.set(requestID, pending);

    const onAbort = () => this.settle(requestID, "cancel");
    turn.signal.addEventListener("abort", onAbort, { once: true });
    try {
      this.enqueue(turn.sessionID, requestID);
      turn.onWaiting?.("input");
      return await answer.promise;
    } finally {
      turn.signal.removeEventListener("abort", onAbort);
      turn.onSettled?.("input");
    }
  }

  /** Settles one pending request. A later event for the same id is ignored. */
  private settle(
    requestID: string,
    action: "accept" | "cancel" | "decline",
    content?: Record<string, unknown>,
  ): boolean {
    const state = this.pending.get(requestID);
    if (state === undefined) return false;

    this.pending.delete(requestID);
    const { sessionID, formID } = state.view;
    const queue = this.queues.get(sessionID);
    const index = queue?.indexOf(requestID);
    if (queue !== undefined && index !== undefined && index >= 0) {
      queue.splice(index, 1);
      if (queue.length === 0) this.queues.delete(sessionID);
    }

    if (action === "accept") state.answer.resolve({ action, content: toContent(content ?? {}) });
    else state.answer.resolve({ action });

    if (action !== "accept") {
      try {
        this.emitter?.cancelled({ requestID, sessionID, formID });
      } catch (error) {
        logWarn("acp", `could not cancel form ${formID} for session ${sessionID}: ${messageOf(error)}`);
      }
    }
    if (index === 0) this.emitHead(sessionID);
    return true;
  }

  settleForm(
    sessionID: string,
    formID: string,
    action: "accept" | "cancel",
    content?: Record<string, unknown>,
  ): boolean {
    for (const [requestID, state] of this.pending) {
      if (state.view.sessionID === sessionID && state.view.formID === formID) {
        return this.settle(requestID, action, content);
      }
    }
    return false;
  }

  settleRequest(
    requestID: string,
    formID: string,
    action: "accept" | "cancel" | "decline",
    content?: Record<string, unknown>,
  ): boolean {
    const state = this.pending.get(requestID);
    if (state === undefined || state.view.formID !== formID) return false;
    return this.settle(requestID, action, content);
  }

  pendingRequests(sessionID?: string): ElicitationRequestView[] {
    return [...this.pending.values()]
      .map((state) => state.view)
      .filter((view) => sessionID === undefined || view.sessionID === sessionID);
  }

  cancelSession(sessionID: string): void {
    const queue = this.queues.get(sessionID);
    this.queues.delete(sessionID);
    for (const requestID of queue ?? []) this.settle(requestID, "cancel");
  }

  close(): void {
    this.closed = true;
    this.queues.clear();
    for (const requestID of this.pending.keys()) this.settle(requestID, "cancel");
  }

  private enqueue(sessionID: string, requestID: string): void {
    let queue = this.queues.get(sessionID);
    if (queue === undefined) {
      queue = [];
      this.queues.set(sessionID, queue);
    }
    const wasEmpty = queue.length === 0;
    queue.push(requestID);
    if (wasEmpty) this.emitHead(sessionID);
  }

  private emitHead(sessionID: string): void {
    const queue = this.queues.get(sessionID);
    if (queue === undefined || queue.length === 0) return;

    const state = this.pending.get(queue[0]!);
    if (state === undefined) return;

    try {
      this.emitter?.request(state.view);
      logInfo("acp", `elicitation ${state.view.requestID} offered to ${sessionID}`);
    } catch (error) {
      logWarn("acp", `could not offer form ${state.view.formID} for session ${sessionID}: ${messageOf(error)}`);
    }
  }
}

/** Maps an ACP form schema to the fields the host form API accepts. */
export function toFormFields(schema: ElicitationSchema | null | undefined): ElicitationField[] {
  if (schema === null || typeof schema !== "object") throw new Error("requestedSchema must be an object");
  if ((schema as { type?: unknown }).type !== "object") throw new Error("requestedSchema.type must be object");

  const properties = (schema as { properties?: unknown }).properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
    throw new Error("requestedSchema.properties must be an object");
  }

  const required = new Set(schema.required ?? []);
  for (const key of required) {
    if (!(key in properties)) throw new Error(`required field ${key} is missing from properties`);
  }

  const fields: ElicitationField[] = [];
  for (const [key, value] of Object.entries(properties)) {
    const field = toField(key, value as ElicitationPropertySchema, required.has(key));
    if (field === undefined) {
      if (required.has(key)) throw new Error(`required field ${key} cannot be represented`);
      logWarn("acp", `ignored an unsupported optional elicitation field: ${key}`);
      continue;
    }
    fields.push(field);
  }
  return fields;
}

function toField(key: string, value: ElicitationPropertySchema, required: boolean): ElicitationField | undefined {
  const schema = value as Record<string, unknown>;
  const title = text(schema["title"]);
  const description = text(schema["description"]);
  const base = {
    key,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(required ? { required: true } : {}),
  };

  const type = text(schema["type"]);
  if (type === "string") {
    const options = stringOptions(schema);
    const format = formatOf(schema["format"]);
    const defaultValue = text(schema["default"]);
    const pattern = text(schema["pattern"]);
    if (pattern !== undefined) {
      try {
        new RegExp(pattern);
      } catch {
        throw new Error(`field ${key} has an invalid pattern`);
      }
    }
    return {
      ...base,
      type: "string",
      ...(format === undefined ? {} : { format }),
      ...bounded(schema["minLength"], key, "minLength"),
      ...bounded(schema["maxLength"], key, "maxLength"),
      ...(pattern === undefined ? {} : { pattern }),
      ...(defaultValue === undefined ? {} : { default: defaultValue }),
      ...(options.length === 0 ? {} : { options }),
    };
  }

  if (type === "number" || type === "integer") {
    const minimum = number(schema["minimum"]);
    const maximum = number(schema["maximum"]);
    return {
      ...base,
      type,
      ...(minimum === undefined ? {} : { minimum }),
      ...(maximum === undefined ? {} : { maximum }),
      ...(number(schema["default"]) === undefined ? {} : { default: number(schema["default"])! }),
    };
  }

  if (type === "boolean") {
    return {
      ...base,
      type: "boolean",
      ...(typeof schema["default"] === "boolean" ? { default: schema["default"] } : {}),
    };
  }

  if (type === "array") {
    const options = arrayOptions(schema["items"]);
    if (options.length === 0) return undefined;

    const selected = Array.isArray(schema["default"])
      ? schema["default"].filter((item): item is string => typeof item === "string")
      : undefined;

    return {
      ...base,
      type: "multiselect",
      options,
      ...bounded(schema["minItems"], key, "minItems"),
      ...bounded(schema["maxItems"], key, "maxItems"),
      ...(selected === undefined ? {} : { default: selected }),
    };
  }

  return undefined;
}

function bounded(
  value: unknown,
  key: string,
  name: "minLength" | "maxLength" | "minItems" | "maxItems",
): { minLength?: number; maxLength?: number; minItems?: number; maxItems?: number } {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`field ${key} has an invalid ${name}`);
  }
  if (name === "minLength") return { minLength: value };
  if (name === "maxLength") return { maxLength: value };
  if (name === "minItems") return { minItems: value };
  return { maxItems: value };
}

function stringOptions(schema: Record<string, unknown>): NonNullable<ElicitationField["options"]> {
  if (schema["enum"] !== undefined) {
    const values = Array.isArray(schema["enum"])
      ? schema["enum"].filter((item): item is string => typeof item === "string")
      : [];
    if (values.length === 0) throw new Error("string field has an empty enum");
    return values.map((item) => ({ value: item, label: item }));
  }

  if (schema["oneOf"] !== undefined) {
    const options = listOptions(schema["oneOf"]);
    if (options.length === 0) throw new Error("string field has an empty oneOf");
    return options;
  }

  return [];
}

/** Multi-select items are either plain enum values or `anyOf` titled options. */
function arrayOptions(items: unknown): NonNullable<ElicitationField["options"]> {
  if (items === null || typeof items !== "object") return [];

  const schema = items as Record<string, unknown>;
  if (schema["enum"] !== undefined) {
    const values = Array.isArray(schema["enum"])
      ? schema["enum"].filter((item): item is string => typeof item === "string")
      : [];
    return values.map((item) => ({ value: item, label: item }));
  }

  return listOptions(schema["anyOf"]);
}

function listOptions(value: unknown): Array<{ value: string; label: string; description?: string }> {
  if (!Array.isArray(value)) return [];

  const options: Array<{ value: string; label: string; description?: string }> = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const constValue = text(entry["const"]);
    if (constValue === undefined) continue;

    const description = text(entry["description"]);
    options.push({
      value: constValue,
      label: text(entry["title"]) ?? constValue,
      ...(description === undefined ? {} : { description }),
    });
  }
  return options;
}

function formatOf(value: unknown): ElicitationField["format"] | undefined {
  if (value === undefined) return undefined;
  if (value === "email" || value === "uri" || value === "date" || value === "date-time") return value;
  throw new Error(`unsupported string format ${String(value)}`);
}

function toContent(answer: Record<string, unknown>): Record<string, ElicitationContentValue> {
  const content: Record<string, ElicitationContentValue> = {};
  for (const [key, value] of Object.entries(answer)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      content[key] = value;
    } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      content[key] = value as string[];
    }
  }
  return content;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
