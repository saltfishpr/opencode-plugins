import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import type { StorageDomain } from "@opencode/plugin/promise/storage";

export interface StoredTabRecord {
  readonly tabID: string;
  readonly ownerId: string;
  readonly kind: "native" | "acp";
  readonly ownerLabel: string;
  readonly parentSessionID: string;
  readonly rootSessionID: string;
  readonly ancestorOwnerIds: readonly string[];
  readonly ancestorSessionIds: readonly string[];
  readonly url: string;
  readonly title: string;
  readonly openedAt: number;
  readonly updatedAt: number;
}

export type AcpReservationState = "pending" | "active";

export interface AcpDelegation {
  readonly reservationId: string;
  readonly tokenHash: string;
  readonly locationCtx: Plugin.Context;
  readonly ownerId: string;
  readonly taskId: string;
  readonly parentSessionID: string;
  readonly rootSessionID: string;
  readonly ancestorOwnerIds: readonly string[];
  readonly ancestorSessionIds: readonly string[];
  state: AcpReservationState;
  acpSessionID?: string;
  agent?: string;
  title?: string;
  readonly createdAt: number;
  updatedAt: number;
}

export interface CreateAcpReservationInput {
  readonly locationCtx: Plugin.Context;
  readonly parentSessionID: string;
  readonly rootSessionID: string;
  readonly ancestorOwnerIds: readonly string[];
  readonly ancestorSessionIds: readonly string[];
  readonly taskId: string;
  readonly agent?: string;
  readonly title?: string;
}

export interface CreateAcpReservationResult {
  readonly reservationId: string;
  readonly token: string;
  readonly delegation: AcpDelegation;
}

export interface ActivateAcpReservationInput {
  readonly reservationId: string;
  readonly acpSessionID?: string;
  readonly agent?: string;
  readonly title?: string;
}

export interface TokenLookupResult {
  readonly delegation: AcpDelegation;
  readonly state: AcpReservationState;
}

export type StorageContext = { readonly storage: StorageDomain };

const TAB_KEY_PREFIX = "tab/";

export function tabKeyPrefix(rootSessionID: string): string {
  return `${TAB_KEY_PREFIX}${rootSessionID}/`;
}

export function tabStorageKey(rootSessionID: string, tabID: string): string {
  return `${TAB_KEY_PREFIX}${rootSessionID}/${tabID}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseStoredTabRecord(value: unknown): StoredTabRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (
    typeof r.tabID !== "string" ||
    typeof r.ownerId !== "string" ||
    (r.kind !== "native" && r.kind !== "acp") ||
    typeof r.ownerLabel !== "string" ||
    typeof r.parentSessionID !== "string" ||
    typeof r.rootSessionID !== "string" ||
    !isStringArray(r.ancestorOwnerIds) ||
    !isStringArray(r.ancestorSessionIds) ||
    typeof r.url !== "string" ||
    typeof r.title !== "string" ||
    typeof r.openedAt !== "number" ||
    typeof r.updatedAt !== "number"
  ) {
    return undefined;
  }
  return {
    tabID: r.tabID,
    ownerId: r.ownerId,
    kind: r.kind,
    ownerLabel: r.ownerLabel,
    parentSessionID: r.parentSessionID,
    rootSessionID: r.rootSessionID,
    ancestorOwnerIds: [...r.ancestorOwnerIds],
    ancestorSessionIds: [...r.ancestorSessionIds],
    url: r.url,
    title: r.title,
    openedAt: r.openedAt,
    updatedAt: r.updatedAt,
  };
}

function toStorageJson(record: StoredTabRecord): { [key: string]: string | number | string[] } {
  return {
    tabID: record.tabID,
    ownerId: record.ownerId,
    kind: record.kind,
    ownerLabel: record.ownerLabel,
    parentSessionID: record.parentSessionID,
    rootSessionID: record.rootSessionID,
    ancestorOwnerIds: [...record.ancestorOwnerIds],
    ancestorSessionIds: [...record.ancestorSessionIds],
    url: record.url,
    title: record.title,
    openedAt: record.openedAt,
    updatedAt: record.updatedAt,
  };
}

export class BrowserStore {
  private readonly rootCaches = new Map<string, Map<string, StoredTabRecord>>();
  private readonly hydrating = new Map<string, Promise<Map<string, StoredTabRecord>>>();
  private readonly byReservationId = new Map<string, AcpDelegation>();
  private readonly byTokenHash = new Map<string, AcpDelegation>();

  private async ensureRootCache(ctx: StorageContext, rootSessionID: string): Promise<Map<string, StoredTabRecord>> {
    const cached = this.rootCaches.get(rootSessionID);
    if (cached !== undefined) return cached;

    const inflight = this.hydrating.get(rootSessionID);
    if (inflight !== undefined) return inflight;

    const promise = (async () => {
      const map = new Map<string, StoredTabRecord>();
      const prefix = tabKeyPrefix(rootSessionID);
      let after: string | undefined;
      while (true) {
        const page = await ctx.storage.scan(after === undefined ? { prefix } : { prefix, after });
        for (const entry of page.entries) {
          const parsed = parseStoredTabRecord(entry.value);
          if (parsed !== undefined && parsed.rootSessionID === rootSessionID) {
            map.set(parsed.tabID, parsed);
          }
        }
        if (page.next === undefined || page.next === after) break;
        after = page.next;
      }
      this.rootCaches.set(rootSessionID, map);
      return map;
    })().finally(() => {
      this.hydrating.delete(rootSessionID);
    });

    this.hydrating.set(rootSessionID, promise);
    return promise;
  }

  async listForRoot(ctx: StorageContext, rootSessionID: string): Promise<StoredTabRecord[]> {
    const cache = await this.ensureRootCache(ctx, rootSessionID);
    return Array.from(cache.values());
  }

  async get(ctx: StorageContext, rootSessionID: string, tabID: string): Promise<StoredTabRecord | undefined> {
    const cache = await this.ensureRootCache(ctx, rootSessionID);
    return cache.get(tabID);
  }

  async put(ctx: StorageContext, record: StoredTabRecord): Promise<void> {
    const cache = await this.ensureRootCache(ctx, record.rootSessionID);
    await ctx.storage.set(tabStorageKey(record.rootSessionID, record.tabID), toStorageJson(record));
    cache.set(record.tabID, record);
  }

  async remove(ctx: StorageContext, rootSessionID: string, tabID: string): Promise<StoredTabRecord | undefined> {
    const cache = await this.ensureRootCache(ctx, rootSessionID);
    const existing = cache.get(tabID);
    cache.delete(tabID);
    await ctx.storage.remove(tabStorageKey(rootSessionID, tabID));
    return existing;
  }

  async removeMany(ctx: StorageContext, rootSessionID: string, tabIDs: readonly string[]): Promise<StoredTabRecord[]> {
    if (tabIDs.length === 0) return [];
    const cache = await this.ensureRootCache(ctx, rootSessionID);
    const removed: StoredTabRecord[] = [];
    for (const tabID of tabIDs) {
      const existing = cache.get(tabID);
      if (existing !== undefined) {
        removed.push(existing);
        cache.delete(tabID);
      }
      await ctx.storage.remove(tabStorageKey(rootSessionID, tabID));
    }
    return removed;
  }

  async clearRoot(ctx: StorageContext, rootSessionID: string): Promise<StoredTabRecord[]> {
    const cache = await this.ensureRootCache(ctx, rootSessionID);
    const existing = Array.from(cache.values());
    for (const record of existing) {
      await ctx.storage.remove(tabStorageKey(rootSessionID, record.tabID));
    }
    this.rootCaches.delete(rootSessionID);
    return existing;
  }

  async reconcileWithLiveTabs(
    ctx: StorageContext,
    rootSessionID: string,
    liveTabIds: ReadonlySet<string> | readonly string[],
  ): Promise<StoredTabRecord[]> {
    const liveSet = liveTabIds instanceof Set ? liveTabIds : new Set(liveTabIds);
    const cache = await this.ensureRootCache(ctx, rootSessionID);
    const staleIds: string[] = [];
    for (const tabID of cache.keys()) {
      if (!liveSet.has(tabID)) staleIds.push(tabID);
    }
    if (staleIds.length === 0) return [];
    return this.removeMany(ctx, rootSessionID, staleIds);
  }

  createAcpReservation(input: CreateAcpReservationInput): CreateAcpReservationResult {
    const reservationId = `brs_${randomUUID()}`;
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    const now = Date.now();
    const delegation: AcpDelegation = {
      reservationId,
      tokenHash,
      locationCtx: input.locationCtx,
      ownerId: `acp:${input.taskId}`,
      taskId: input.taskId,
      parentSessionID: input.parentSessionID,
      rootSessionID: input.rootSessionID,
      ancestorOwnerIds: [...input.ancestorOwnerIds],
      ancestorSessionIds: [...input.ancestorSessionIds],
      state: "pending",
      agent: input.agent,
      title: input.title,
      createdAt: now,
      updatedAt: now,
    };
    this.byReservationId.set(reservationId, delegation);
    this.byTokenHash.set(tokenHash, delegation);
    return { reservationId, token, delegation };
  }

  activateAcpReservation(input: ActivateAcpReservationInput): AcpDelegation | undefined {
    const delegation = this.byReservationId.get(input.reservationId);
    if (delegation === undefined) return undefined;
    delegation.state = "active";
    if (input.acpSessionID !== undefined) delegation.acpSessionID = input.acpSessionID;
    if (input.agent !== undefined) delegation.agent = input.agent;
    if (input.title !== undefined) delegation.title = input.title;
    delegation.updatedAt = Date.now();
    return delegation;
  }

  releaseAcpReservation(reservationId: string): boolean {
    const delegation = this.byReservationId.get(reservationId);
    if (delegation === undefined) return false;
    this.byReservationId.delete(reservationId);
    this.byTokenHash.delete(delegation.tokenHash);
    return true;
  }

  lookupToken(token: string): TokenLookupResult | null {
    if (token.length === 0) return null;
    const delegation = this.byTokenHash.get(hashToken(token));
    if (delegation === undefined) return null;
    return { delegation, state: delegation.state };
  }

  releaseForLocation(locationCtx: Plugin.Context): number {
    let released = 0;
    for (const [id, delegation] of this.byReservationId.entries()) {
      if (delegation.locationCtx === locationCtx) {
        this.byReservationId.delete(id);
        this.byTokenHash.delete(delegation.tokenHash);
        released += 1;
      }
    }
    return released;
  }

  releaseForRoot(rootSessionID: string): number {
    let released = 0;
    for (const [id, delegation] of this.byReservationId.entries()) {
      if (
        delegation.rootSessionID === rootSessionID ||
        delegation.parentSessionID === rootSessionID ||
        delegation.ancestorSessionIds.includes(rootSessionID)
      ) {
        this.byReservationId.delete(id);
        this.byTokenHash.delete(delegation.tokenHash);
        released += 1;
      }
    }
    return released;
  }

  clearAllReservations(): void {
    this.byReservationId.clear();
    this.byTokenHash.clear();
  }
}
