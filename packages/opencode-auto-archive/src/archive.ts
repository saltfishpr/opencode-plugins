export const DAY_MS = 86_400_000;

const PAGE_LIMIT = 200;

/** The subset of a session the idle rules read. */
export type SessionLike = {
  readonly id: string;
  readonly parentID?: string;
  readonly time: {
    readonly created: number;
    readonly updated: number;
    readonly busy?: number;
    readonly idle?: number;
    readonly archived?: number;
  };
};

/** The session reads and writes a scan uses. */
export type SessionSource = {
  list(
    input?: {
      readonly parentID?: string | null;
      readonly archived?: boolean;
      readonly limit?: number;
      readonly order?: "asc" | "desc";
      readonly cursor?: string;
    },
    options?: { readonly signal?: AbortSignal },
  ): Promise<{
    readonly data: readonly SessionLike[];
    readonly cursor: { readonly next?: string | null };
  }>;
  update(
    input: { readonly sessionID: string; readonly archived?: boolean },
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
};

export type IdleCandidate = {
  readonly id: string;
  /** When the session last showed activity; always at most `now`. */
  readonly lastActivityAt: number;
};

export type CollectedCandidates = {
  /** Sessions the scan looked at, archived and subagent sessions included. */
  readonly scanned: number;
  readonly candidates: readonly IdleCandidate[];
};

/**
 * The session's most recent activity: creation, update, and execution
 * start/end. Viewing a session does not count, by design.
 */
export function lastActivityAt(session: SessionLike): number {
  return Math.max(session.time.created, session.time.updated, session.time.busy ?? 0, session.time.idle ?? 0);
}

/** An execution is running or awaiting a retry while its start is newer than its last end. */
export function isRunning(session: SessionLike): boolean {
  return (session.time.busy ?? 0) > (session.time.idle ?? 0);
}

/** Only top-level, unarchived, inactive sessions older than `idleMs` qualify. */
export function isIdleCandidate(session: SessionLike, now: number, idleMs: number): boolean {
  if (session.parentID !== undefined) return false;
  if (session.time.archived !== undefined) return false;
  if (isRunning(session)) return false;
  return now - lastActivityAt(session) >= idleMs;
}

/**
 * PAGES through every unarchived top-level session on the server and returns
 * the idle ones. Collecting first keeps the list cursor stable while archiving.
 */
export async function collectIdleCandidates(
  source: SessionSource,
  idleMs: number,
  signal: AbortSignal,
  now: number = Date.now(),
): Promise<CollectedCandidates> {
  const candidates: IdleCandidate[] = [];
  let scanned = 0;
  let cursor: string | undefined;

  do {
    const page = await source.list(
      { parentID: null, archived: false, limit: PAGE_LIMIT, order: "asc", cursor },
      { signal },
    );
    signal.throwIfAborted();
    for (const session of page.data) {
      scanned += 1;
      if (!isIdleCandidate(session, now, idleMs)) continue;
      candidates.push({ id: session.id, lastActivityAt: lastActivityAt(session) });
    }
    cursor = page.cursor.next ?? undefined;
  } while (cursor !== undefined);

  return { scanned, candidates };
}

/** Archives the collected sessions one by one, tolerating sessions deleted meanwhile. */
export async function archiveCandidates(
  source: SessionSource,
  candidates: readonly IdleCandidate[],
  signal: AbortSignal,
): Promise<{ readonly archived: number; readonly failed: number }> {
  let archived = 0;
  let failed = 0;

  for (const candidate of candidates) {
    signal.throwIfAborted();
    try {
      await source.update({ sessionID: candidate.id, archived: true }, { signal });
      archived += 1;
    } catch (error) {
      if (signal.aborted) throw error;
      failed += 1;
    }
  }

  return { archived, failed };
}
