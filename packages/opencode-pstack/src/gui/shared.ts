import { INHERIT_PARENT, type RoleKey } from "../config.js";
import type { AvailableModel, RoleConfig } from "../rpc.js";

const BACKOFF_MS = [0, 100, 200, 400, 800, 1600] as const;

export const DEFAULT_VARIANT_VALUE = "__default__";

function isLocationUnavailable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    (error as { type?: unknown }).type === "rpc.unavailable"
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries a read-only call while its location finishes loading. Never use this
 * for a mutation: `rpc.unavailable` also covers a call interrupted midway, so a
 * retry could apply the change twice.
 */
export async function retryUnavailable<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const backoff = BACKOFF_MS[attempt];
      if (backoff === undefined || !isLocationUnavailable(error)) throw error;
      if (backoff > 0) await delay(backoff);
    }
  }
}

export function modelBase(model: Pick<AvailableModel, "providerID" | "modelID">): string {
  return `${model.providerID}/${model.modelID}`;
}

export function formatModelLabel(model: Pick<AvailableModel, "providerID" | "modelID" | "name">): string {
  const display = model.name.trim() || model.modelID;
  return `${display} (${model.providerID})`;
}

export function splitModelSpec(spec: string): { base: string; variant: string | undefined } {
  const trimmed = spec.trim();
  if (trimmed === "" || trimmed === INHERIT_PARENT) {
    return { base: INHERIT_PARENT, variant: undefined };
  }
  const hashIndex = trimmed.lastIndexOf("#");
  if (hashIndex > 0) {
    const base = trimmed.slice(0, hashIndex);
    const variant = trimmed.slice(hashIndex + 1) || undefined;
    return { base, variant };
  }
  return { base: trimmed, variant: undefined };
}

export function joinModelSpec(base: string, variant: string | undefined): string {
  if (base === INHERIT_PARENT) return INHERIT_PARENT;
  if (!variant || variant === DEFAULT_VARIANT_VALUE) return base;
  return `${base}#${variant}`;
}

export function cloneRoles(roles: RoleConfig): RoleConfig {
  return {
    "feature, refactoring": roles["feature, refactoring"],
    "bug-fix": roles["bug-fix"],
    "perf-issue": roles["perf-issue"],
    hillclimb: roles.hillclimb,
    "judgment and prose": roles["judgment and prose"],
    "swarm workers": roles["swarm workers"],
    "arena runners": [...roles["arena runners"]],
    "arena cross-judge pool": [...roles["arena cross-judge pool"]],
    "interrogate reviewers": [...roles["interrogate reviewers"]],
  };
}

export function roleEntryId(role: RoleKey): string {
  return `pstack-role-${role.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
}

export function pickNextModelForPanel(
  currentSpecs: readonly string[],
  availableModels: readonly AvailableModel[],
): string {
  const existingBases = new Set(currentSpecs.map((spec) => splitModelSpec(spec).base));
  const candidate = availableModels.find((model) => !existingBases.has(modelBase(model))) ?? availableModels[0];
  return candidate ? modelBase(candidate) : INHERIT_PARENT;
}
