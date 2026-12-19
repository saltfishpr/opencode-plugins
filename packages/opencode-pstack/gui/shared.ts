import type { AvailableModel, Budget, RoleConfig, SettingsView } from "../src/rpc";

export type { AvailableModel, Budget, RoleConfig, SettingsView };

export const SINGLE_ROLE_KEYS = [
  "feature, refactoring",
  "bug-fix",
  "perf-issue",
  "hillclimb",
  "judgment and prose",
  "swarm workers",
] as const satisfies readonly (keyof RoleConfig)[];
export type SingleRoleKey = (typeof SINGLE_ROLE_KEYS)[number];

export const LIST_ROLE_KEYS = [
  "arena runners",
  "arena cross-judge pool",
  "interrogate reviewers",
] as const satisfies readonly (keyof RoleConfig)[];
export type ListRoleKey = (typeof LIST_ROLE_KEYS)[number];

export const INHERIT_PARENT = "inherit-parent";

export function isBudget(value: unknown): value is Budget {
  return value === "large" || value === "medium" || value === "small";
}

export function modelBase(model: Pick<AvailableModel, "providerID" | "modelID">): string {
  return `${model.providerID}/${model.modelID}`;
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
