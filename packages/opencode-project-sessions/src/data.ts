import type { SessionInfo } from "@opencode/client";
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";

import type { NavigatorContext } from "./definition";
import type { Snapshot } from "./model";

type Phase = "initial" | "backfill" | "done" | "initial-failed" | "backfill-failed";
type ApplyChange = (id: string, session: SessionInfo | null) => void;

export function createNavigatorData(
  ctx: NavigatorContext,
  cache: Map<string, Snapshot>,
  currentSession: () => { server: string; id: string } | undefined,
) {
  const [state, setState] = createStore<{
    snapshots: Record<string, Snapshot>;
    phase: Record<string, Phase>;
    locating: Record<string, string | undefined>;
    eventErrors: Record<string, boolean>;
  }>({ snapshots: Object.fromEntries(cache), phase: {}, locating: {}, eventErrors: {} });
  const [revision, setRevision] = createSignal(0);
  const applyChanges = new Map<string, ApplyChange>();

  function publish(server: string, snapshot: Snapshot) {
    cache.set(server, snapshot);
    setState("snapshots", server, snapshot);
  }

  function updateSnapshot(server: string, id: string, session: SessionInfo | null) {
    const snapshot = state.snapshots[server];
    if (!snapshot) return;
    const index = snapshot.sessions.findIndex((item) => item.id === id);
    if (index === -1 && !session) return;
    const sessions = [...snapshot.sessions];
    if (!session) sessions.splice(index, 1);
    else if (index === -1) sessions.push(session);
    else sessions[index] = session;
    publish(server, { ...snapshot, sessions });
  }

  createEffect(() => {
    revision();
    const servers = ctx.servers.list().flatMap((id) => {
      const server = ctx.servers.get(id);
      return server
        ? [{ id, client: server.client, data: server.data, connected: server.connected, compatible: server.compatible }]
        : [];
    });
    const controller = new AbortController();
    const signal = controller.signal;
    onCleanup(() => controller.abort());
    const request = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });

    untrack(() => {
      applyChanges.clear();
      const listed = new Set(servers.map((server) => server.id));
      for (const id of Object.keys(state.snapshots)) {
        if (!listed.has(id)) {
          setState("snapshots", (snapshots) => {
            const next = { ...snapshots };
            delete next[id];
            return next;
          });
          cache.delete(id);
        }
      }

      for (const server of servers) {
        const id = server.id;
        setState("eventErrors", id, false);
        setState("locating", id, undefined);
        if (!server.connected || !server.compatible) {
          setState("phase", id, "initial-failed");
          continue;
        }
        setState("phase", id, "initial");

        const previous = state.snapshots[id]?.sessions ?? [];
        const sessions = new Map<string, SessionInfo>();
        const changed = new Map<string, SessionInfo | null>();
        const versions = new Map<string, number>();
        const invalidate = (sessionID: string) => {
          const version = (versions.get(sessionID) ?? 0) + 1;
          versions.set(sessionID, version);
          return version;
        };
        const applyChange: ApplyChange = (sessionID, session) => {
          const visible = session && !session.parentID && session.time.archived === undefined ? session : null;
          changed.set(sessionID, visible);
          updateSnapshot(id, sessionID, visible);
        };
        applyChanges.set(id, (sessionID, session) => {
          invalidate(sessionID);
          applyChange(sessionID, session);
        });

        onCleanup(
          server.data.listen(({ details: event }) => {
            if (event.type === "session.deleted" || event.type === "session.archived") {
              invalidate(event.data.sessionID);
              applyChange(event.data.sessionID, null);
              return;
            }
            if (
              event.type !== "session.created" &&
              event.type !== "session.renamed" &&
              event.type !== "session.moved" &&
              event.type !== "session.unarchived" &&
              event.type !== "session.execution.started" &&
              event.type !== "session.execution.succeeded" &&
              event.type !== "session.execution.failed" &&
              event.type !== "session.execution.interrupted"
            )
              return;
            const sessionID = event.data.sessionID;
            const version = invalidate(sessionID);
            void server.client.session
              .get({ sessionID }, request())
              .then((session) => {
                if (!signal.aborted && versions.get(sessionID) === version) applyChange(sessionID, session);
              })
              .catch(() => {
                if (!signal.aborted && versions.get(sessionID) === version) setState("eventErrors", id, true);
              });
          }),
        );

        const listPage = (cursor?: string) =>
          server.client.session.list({ parentID: null, archived: false, limit: 200, order: "desc", cursor }, request());
        void (async () => {
          try {
            const [projects, firstPage] = await Promise.all([server.client.project.list({}, request()), listPage()]);
            if (signal.aborted) return;
            let page = firstPage;
            while (!signal.aborted) {
              for (const session of page.data) sessions.set(session.id, session);
              const cursor = page.cursor.next ?? undefined;
              // Keep older cached pages until a complete refresh can replace them.
              const visible = new Map((cursor ? previous : []).map((session) => [session.id, session]));
              for (const [sessionID, session] of sessions) visible.set(sessionID, session);
              for (const [sessionID, session] of changed) {
                if (session) visible.set(sessionID, session);
                else visible.delete(sessionID);
              }
              publish(id, { sessions: [...visible.values()], projects });

              if (page === firstPage && cursor) {
                const current = currentSession();
                if (current?.server === id && !visible.has(current.id) && !versions.has(current.id)) {
                  const sessionID = current.id;
                  setState("locating", id, sessionID);
                  void server.client.session
                    .get({ sessionID }, request())
                    .then((session) => {
                      // Pages or events that arrived after the lookup began take precedence.
                      if (!signal.aborted && !versions.has(sessionID) && !sessions.has(sessionID)) {
                        applyChange(sessionID, session);
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      if (!signal.aborted) setState("locating", id, undefined);
                    });
                }
              }

              setState("phase", id, cursor ? "backfill" : "done");
              if (!cursor) return;
              page = await listPage(cursor);
            }
          } catch {
            if (!signal.aborted)
              setState("phase", id, state.phase[id] === "initial" ? "initial-failed" : "backfill-failed");
          }
        })();
      }
    });
  });

  const snapshots = createMemo(() =>
    Object.fromEntries(ctx.servers.list().flatMap((id) => (state.snapshots[id] ? [[id, state.snapshots[id]]] : []))),
  );
  const isInitial = (id: string) =>
    state.phase[id] === "initial" || (state.phase[id] === undefined && !!ctx.servers.get(id));
  const initialLoading = () => ctx.servers.list().some(isInitial);
  const backfilling = () => ctx.servers.list().some((id) => state.phase[id] === "backfill");
  return {
    snapshots,
    initialLoading,
    backfilling,
    loading: () => initialLoading() || backfilling(),
    loadingSession: (server: string, id: string) =>
      ctx.servers.get(server) !== undefined &&
      (isInitial(server) || state.phase[server] === "backfill" || state.locating[server] === id),
    failed: () => ctx.servers.list().some((id) => state.phase[id] === "initial-failed" || state.eventErrors[id]),
    backfillFailed: () => ctx.servers.list().some((id) => state.phase[id] === "backfill-failed"),
    refresh: () => setRevision((value) => value + 1),
    update(server: string, session: SessionInfo) {
      applyChanges.get(server)?.(session.id, session);
    },
    remove(server: string, id: string) {
      const apply = applyChanges.get(server);
      if (apply) apply(id, null);
      else updateSnapshot(server, id, null);
    },
  };
}
