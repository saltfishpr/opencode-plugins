import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionOutcome,
  RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import { isAbsolute, relative, sep } from "node:path";
import type { AcpClient, HostContext } from "../acp/index.js";
import type { ElicitationBroker } from "./elicitation.js";
import type { PermissionBroker } from "./permission.js";

export type ReverseRequestKind = "approval" | "input";

/** The OpenCode turn an ACP reverse request belongs to. */
export interface TurnContext {
  readonly sessionID: string;
  readonly agentID: string;
  readonly agentName: string;
  /** Absolute working directory the ACP session was created with. */
  readonly cwd: string;
  /** Aborts when the turn is cancelled or ends. */
  readonly signal: AbortSignal;
  /** Set for requests raised by a background task. */
  readonly taskID?: string;
  readonly taskName?: string;
  /** Reports that the user has to act before the agent can continue. */
  readonly onWaiting?: (kind: ReverseRequestKind) => void;
  /** Reports that the pending request settled, one way or another. */
  readonly onSettled?: (kind: ReverseRequestKind) => void;
}

export interface ReverseRequestRegistration {
  readonly turn: TurnContext;
  readonly permission: PermissionBroker;
  readonly elicitation: ElicitationBroker;
}

/**
 * Routes an ACP reverse request from any session in a task's session tree back
 * to the task's OpenCode session. Requests from an unrelated session are
 * cancelled rather than shown to the wrong user.
 */
export class ReverseRequestRouter {
  private readonly registrations = new Map<string, ReverseRequestRegistration>();

  register(acpSessionID: string, registration: ReverseRequestRegistration): () => void {
    this.registrations.set(acpSessionID, registration);
    return () => {
      if (this.registrations.get(acpSessionID) === registration) this.registrations.delete(acpSessionID);
    };
  }

  permission(
    client: AcpClient,
    params: RequestPermissionRequest,
    host: HostContext,
  ): Promise<RequestPermissionOutcome> {
    const registration = this.ancestorFor(client, params.sessionId);
    if (registration === undefined) return Promise.resolve({ outcome: "cancelled" });
    return registration.permission.request(params, withHost(registration.turn, host, client, params.sessionId));
  }

  elicitation(
    client: AcpClient,
    params: CreateElicitationRequest,
    host: HostContext,
  ): Promise<CreateElicitationResponse> {
    const sessionID = host.sessionId;
    if (sessionID === undefined) return Promise.resolve({ action: "decline" });

    const registration = this.ancestorFor(client, sessionID);
    if (registration === undefined) return Promise.resolve({ action: "decline" });
    return registration.elicitation.request(params, withHost(registration.turn, host, client, sessionID));
  }

  clear(): void {
    this.registrations.clear();
  }

  private ancestorFor(client: AcpClient, acpSessionID: string): ReverseRequestRegistration | undefined {
    const visited = new Set<string>();
    let current: string | null = acpSessionID;

    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const registration = this.registrations.get(current);
      if (registration !== undefined) return registration;
      current = client.getSession(current)?.getSnapshot().parentSessionId ?? null;
    }
    return undefined;
  }
}

function withHost(turn: TurnContext, host: HostContext, client: AcpClient, sessionID: string): TurnContext {
  const child = client.getSession(sessionID)?.getSnapshot();
  const cwd = child?.kind === "subagent" && withinDirectory(turn.cwd, child.cwd) ? child.cwd : turn.cwd;

  return {
    ...turn,
    cwd,
    signal: AbortSignal.any([turn.signal, host.signal]),
  };
}

function withinDirectory(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
