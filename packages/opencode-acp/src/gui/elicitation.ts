import type { Cleanup, ServerRef } from "@opencode/plugin/gui";
import { createEffect } from "solid-js";
import { delay } from "../async.js";
import { AcpRpc, type ElicitationRequestView } from "../rpc.js";
import type { GuiContext } from "./definition.js";
import { retryUnavailable } from "./shared/location.js";

const CREATE_ATTEMPTS = 3;

interface Attached {
  readonly client: unknown;
  readonly reconcile: () => Promise<void>;
  readonly dispose: Cleanup;
}

/**
 * Creates the native `mcp-elicitation` form for a pending ACP request and
 * reconciles forms that outlived a window or a plugin instance.
 *
 * The server owns the request. This bridge only creates a missing form,
 * adopts a duplicate, and reports terminal state; it never claims a request
 * or polls form state.
 */
export function startElicitationBridge(ctx: GuiContext): Cleanup {
  const attached = new Map<string, Attached>();

  createEffect(() => {
    const ids = new Set(ctx.servers.list());

    for (const [id, entry] of [...attached]) {
      const server = ctx.servers.get(id);
      if (ids.has(id) && server !== undefined && server.client === entry.client) continue;
      entry.dispose();
      attached.delete(id);
    }

    for (const id of ids) {
      const server = ctx.servers.get(id);
      if (server === undefined || !server.connected || !server.compatible) continue;

      const existing = attached.get(id);
      if (existing?.client === server.client) continue;
      existing?.dispose();
      const { reconcile, dispose } = attach(ctx, server);
      attached.set(id, { client: server.client, reconcile, dispose });
    }
  });

  // Session changes are the cheap moment to fill a form whose event was lost.
  createEffect(() => {
    ctx.sessions.current();
    ctx.sessions.list();
    for (const entry of attached.values()) void entry.reconcile();
  });

  return () => {
    for (const entry of attached.values()) entry.dispose();
    attached.clear();
  };
}

function attach(ctx: GuiContext, server: ServerRef): { reconcile: () => Promise<void>; dispose: Cleanup } {
  const rpc = server.client.rpc(AcpRpc);
  const forms = () => server.client.session.form;
  const active = new Set<string>();
  const handling = new Map<string, { cancelled: boolean }>();

  const find = async (request: ElicitationRequestView) => {
    try {
      const listed = await forms().list({ sessionID: request.sessionID });
      return listed.find((item) => item.id === request.formID);
    } catch {
      return undefined;
    }
  };

  const settle = async (
    request: ElicitationRequestView,
    action: "accept" | "cancel" | "decline",
    content?: Record<string, unknown>,
  ) => {
    try {
      await rpc.settleElicitation(
        {
          requestID: request.requestID,
          formID: request.formID,
          action,
          ...(content === undefined ? {} : { content }),
        },
        { location: { directory: request.directory } },
      );
    } catch {
      // The server already settled or gave up on this request.
    }
  };

  const cancel = async (sessionID: string, formID: string) => {
    try {
      await forms().cancel({ sessionID, formID: formID as never });
    } catch {
      // The form is already answered or the session is gone.
    }
  };

  const adopt = (request: ElicitationRequestView) => {
    active.add(request.requestID);
  };

  const create = async (request: ElicitationRequestView) => {
    await forms().create({
      id: request.formID as never,
      sessionID: request.sessionID,
      title:
        request.taskName === undefined
          ? ctx.t("elicitation.title", { agent: request.agentName })
          : ctx.t("elicitation.titleTask", { agent: request.agentName, task: request.taskName }),
      metadata: {
        kind: "mcp-elicitation",
        ...(request.message === undefined ? {} : { message: request.message }),
        acp: {
          requestID: request.requestID,
          sessionID: request.sessionID,
          agentID: request.agentID,
          ...(request.taskID === undefined ? {} : { taskID: request.taskID }),
          ...(request.taskName === undefined ? {} : { taskName: request.taskName }),
        },
      },
      fields: request.fields as never,
    });
  };

  const handle = async (request: ElicitationRequestView): Promise<void> => {
    const { requestID, sessionID, formID } = request;
    if (active.has(requestID) || handling.has(requestID)) return;
    const state = { cancelled: false };
    handling.set(requestID, state);

    try {
      const existing = await find(request);
      if (state.cancelled) return;
      if (existing) {
        adopt(request);
        return;
      }

      for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt += 1) {
        try {
          await create(request);
          if (state.cancelled) await cancel(sessionID, formID);
          else adopt(request);
          return;
        } catch (error) {
          if (state.cancelled) {
            await cancel(sessionID, formID);
            return;
          }
          const duplicate = await find(request);
          if (state.cancelled) return;
          if (duplicate) {
            adopt(request);
            return;
          }
          const name = error instanceof Error ? error.name : "";
          const reason =
            error !== null && typeof error === "object" ? (error as { reason?: unknown }).reason : undefined;
          if (name === "InvalidRequestError") {
            await settle(request, "decline");
            return;
          }
          if (name === "SessionNotFoundError" || name === "LocationNotFoundError" || name === "NotFoundError") {
            await settle(request, "cancel");
            return;
          }
          if (name !== "ConflictError" && reason !== "Transport" && reason !== "UnexpectedStatus") {
            await settle(request, "decline");
            return;
          }
          await delay(250 * (attempt + 1));
          if (state.cancelled) return;
        }
      }

      await settle(request, "decline");
    } finally {
      handling.delete(requestID);
    }
  };

  const reconcile = async (): Promise<void> => {
    let pending: ElicitationRequestView[];
    try {
      const result = await retryUnavailable(() => rpc.pendingElicitations({}));
      pending = result.requests;
    } catch {
      return;
    }

    const pendingRequestIDs = new Set(pending.map((request) => request.requestID));
    for (const requestID of [...active]) {
      if (!pendingRequestIDs.has(requestID)) active.delete(requestID);
    }

    const bySession = new Map<string, ElicitationRequestView[]>();
    for (const request of pending) {
      const list = bySession.get(request.sessionID);
      if (list === undefined) bySession.set(request.sessionID, [request]);
      else list.push(request);
    }

    for (const [sessionID, requests] of bySession) {
      const first = requests[0];
      if (first !== undefined) await handle(first);
    }

    const pendingIDs = new Set(pending.map((request) => request.formID));
    const sessionIDs = new Set<string>([
      ...bySession.keys(),
      ...server.data.session.list().map((session) => session.id),
    ]);
    for (const sessionID of sessionIDs) {
      let listed;
      try {
        listed = await forms().list({ sessionID });
      } catch {
        continue;
      }
      for (const item of listed) {
        const acp = item.metadata?.["acp"] as { requestID?: unknown } | undefined;
        if (typeof acp?.requestID !== "string" || pendingIDs.has(item.id)) continue;
        await cancel(sessionID, item.id);
      }
    }
  };

  const offRequest = rpc.events.on("elicitation", (event) => {
    void handle(event.data);
  });

  const offCancelled = rpc.events.on("elicitationCancelled", (event) => {
    const { requestID, sessionID, formID } = event.data;
    const state = handling.get(requestID);
    if (state !== undefined) state.cancelled = true;
    if (!active.delete(requestID) && state === undefined) return;
    void cancel(sessionID, formID);
  });

  void reconcile();

  return {
    reconcile,
    dispose: () => {
      offRequest();
      offCancelled();
      active.clear();
    },
  };
}
