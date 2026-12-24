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

export function joinModelSpec(base: string, variant: string | undefined): string {
  if (base === INHERIT_PARENT) return INHERIT_PARENT;
  if (!variant) return base;
  return `${base}#${variant}`;
}

export function applyModelToRoleSpec(
  spec: string,
  targetBase: string,
  targetVariants: readonly string[] | undefined,
): string {
  if (targetBase === INHERIT_PARENT) return INHERIT_PARENT;
  const { variant } = splitModelSpec(spec);
  const preservedVariant = variant !== undefined && targetVariants?.includes(variant) === true ? variant : undefined;
  return joinModelSpec(targetBase, preservedVariant);
}

export interface BulkModelPreview {
  readonly changed: number;
  readonly touched: number;
  readonly variantResets: number;
  readonly variantClears: number;
}

export function previewSingleRoleModel(
  activeRoles: RoleConfig,
  savedRoles: RoleConfig,
  targetBase: string,
  targetVariants: readonly string[] | undefined,
): BulkModelPreview {
  let changed = 0;
  let touched = 0;
  let variantResets = 0;
  let variantClears = 0;

  for (const key of SINGLE_ROLE_KEYS) {
    const current = activeRoles[key];
    const next = applyModelToRoleSpec(current, targetBase, targetVariants);
    if (next === current) continue;
    changed += 1;
    if (current !== savedRoles[key]) touched += 1;
    const variant = splitModelSpec(current).variant;
    if (variant === undefined) continue;
    if (targetBase === INHERIT_PARENT) {
      variantClears += 1;
    } else if (targetVariants?.includes(variant) !== true) {
      variantResets += 1;
    }
  }

  return { changed, touched, variantResets, variantClears };
}
