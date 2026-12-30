import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";

import type { PrincipalRef } from "./store.js";

export const HOST_SESSION_NAMESPACE = "opencode.session";

export interface ResolvedTreeScope {
  readonly scopeKey: string;
  readonly rootSessionID: string;
  readonly projectID: string;
  readonly directory: string;
  readonly parentSessionID: string;
  readonly isConfirmedRoot: boolean;
}

export function sessionOwnerKey(sessionID: string): string {
  return createHash("sha256").update(`${HOST_SESSION_NAMESPACE}\0${sessionID}`).digest("hex");
}

export function sessionOwnerPrincipal(ownerKey: string): PrincipalRef {
  return { namespace: HOST_SESSION_NAMESPACE, subject: ownerKey };
}

export function computeScopeKey(
  serviceKey: string,
  projectID: string,
  directory: string,
  rootSessionID: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([serviceKey, projectID, directory, rootSessionID]))
    .digest("hex");
}

export async function resolveOpenCodeTreeScope(
  ctx: Plugin.Context,
  parentSessionID: string,
  serviceKey: string,
): Promise<ResolvedTreeScope> {
  let cursor = parentSessionID;
  let rootSessionID = parentSessionID;
  let projectID = String(ctx.location.project.id);
  let directory = String(ctx.location.directory);
  let isConfirmedRoot = false;
  const seen = new Set<string>();

  for (let depth = 0; depth < 32; depth += 1) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const session = await ctx.session.get({ sessionID: cursor as never }).catch(() => undefined);
    if (session === undefined) break;
    rootSessionID = String(session.id);
    projectID = String(session.projectID ?? projectID);
    directory = String(session.location.directory ?? directory);
    if (session.parentID === undefined) {
      isConfirmedRoot = depth === 0 && rootSessionID === parentSessionID;
      break;
    }
    cursor = String(session.parentID);
    rootSessionID = cursor;
  }

  return {
    scopeKey: computeScopeKey(serviceKey, projectID, directory, rootSessionID),
    rootSessionID,
    projectID,
    directory,
    parentSessionID,
    isConfirmedRoot,
  };
}
