import type { AvailableModel, RoleConfig, SettingsView } from "../src/rpc";

export type { AvailableModel, RoleConfig, SettingsView };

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

export function joinModelSpec(base: string, variant: string | undefined): string {
  if (base === INHERIT_PARENT) return INHERIT_PARENT;
  if (!variant) return base;
  return `${base}#${variant}`;
}

export interface BulkModelPreview {
  readonly changed: number;
  readonly touched: number;
  readonly variantResets: number;
  readonly variantClears: number;
}

export function previewSingleRoleSpec(
  activeRoles: RoleConfig,
  savedRoles: RoleConfig,
  targetSpec: string,
): BulkModelPreview {
  let changed = 0;
  let touched = 0;
  let variantResets = 0;
  let variantClears = 0;
  const { base: targetBase, variant: targetVariant } = splitModelSpec(targetSpec);

  for (const key of SINGLE_ROLE_KEYS) {
    const current = activeRoles[key];
    const next = targetBase === INHERIT_PARENT ? INHERIT_PARENT : targetSpec;
    if (next === current) continue;
    changed += 1;
    if (current !== savedRoles[key]) touched += 1;
    const variant = splitModelSpec(current).variant;
    if (variant === undefined) continue;
    if (targetBase === INHERIT_PARENT) {
      variantClears += 1;
    } else if (targetVariant === undefined) {
      variantResets += 1;
    }
  }

  return { changed, touched, variantResets, variantClears };
}
