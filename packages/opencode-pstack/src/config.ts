import { z } from "zod";

export const PLUGIN_ID = "opencode-pstack";
export const SETTINGS_KEY = "pstack/settings";

export const BUDGETS = ["large", "medium", "small"] as const;
export const BudgetSchema = z.enum(BUDGETS);
export type Budget = z.infer<typeof BudgetSchema>;

export const DEFAULT_BUDGET: Budget = "large";

export const SINGLE_ROLE_KEYS = [
  "feature, refactoring",
  "bug-fix",
  "perf-issue",
  "hillclimb",
  "judgment and prose",
  "swarm workers",
] as const;
export type SingleRoleKey = (typeof SINGLE_ROLE_KEYS)[number];

export const LIST_ROLE_KEYS = ["arena runners", "arena cross-judge pool", "interrogate reviewers"] as const;
export type ListRoleKey = (typeof LIST_ROLE_KEYS)[number];

export const ALL_ROLE_KEYS = [...SINGLE_ROLE_KEYS, ...LIST_ROLE_KEYS] as const;
export type RoleKey = (typeof ALL_ROLE_KEYS)[number];

export const INHERIT_PARENT = "inherit-parent";

export const EFFORT_LADDER = ["xhigh", "high", "medium", "low"] as const;
export type EffortLevel = (typeof EFFORT_LADDER)[number];

const BUDGET_STEP_OFFSET: Record<Budget, number> = {
  large: 0,
  medium: 1,
  small: 2,
};

const ROLE_BASE_EFFORT: Record<RoleKey, EffortLevel> = {
  "feature, refactoring": "xhigh",
  "bug-fix": "xhigh",
  "perf-issue": "xhigh",
  hillclimb: "xhigh",
  "judgment and prose": "xhigh",
  "swarm workers": "high",
  "arena runners": "high",
  "arena cross-judge pool": "high",
  "interrogate reviewers": "high",
};

export interface ParsedModelSpec {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
}

/**
 * Parses a model spec string (`providerID/modelID` or `providerID/modelID#variant`).
 * Returns `null` for `inherit-parent`, or `undefined` when the format is invalid.
 */
export function parseModelSpec(spec: string): ParsedModelSpec | null | undefined {
  const trimmed = spec.trim();
  if (trimmed === INHERIT_PARENT) return null;
  if (trimmed.length === 0 || /\s/.test(trimmed)) return undefined;

  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;

  const providerID = trimmed.slice(0, slash);
  const rest = trimmed.slice(slash + 1);
  const hash = rest.lastIndexOf("#");
  if (hash === -1) {
    return rest.length > 0 ? { providerID, modelID: rest } : undefined;
  }

  const modelID = rest.slice(0, hash);
  const variant = rest.slice(hash + 1);
  if (modelID.length === 0 || variant.length === 0) return undefined;
  return { providerID, modelID, variant };
}

export function formatModelSpec(ref: ParsedModelSpec | typeof INHERIT_PARENT): string {
  if (ref === INHERIT_PARENT) return INHERIT_PARENT;
  const base = `${ref.providerID}/${ref.modelID}`;
  return ref.variant !== undefined && ref.variant.length > 0 ? `${base}#${ref.variant}` : base;
}

/** Normalizes user/skill aliases (`auto` -> `inherit-parent`) while preserving valid specs. */
export function normalizeModelSpecInput(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "auto") return INHERIT_PARENT;
  return trimmed;
}

export const ModelSpecSchema = z.string().refine((value) => parseModelSpec(value) !== undefined, {
  message: `Expected "${INHERIT_PARENT}" or "<providerID>/<modelID>[#<variant>]"`,
});

export const RoleConfigSchema = z.strictObject({
  "feature, refactoring": ModelSpecSchema,
  "bug-fix": ModelSpecSchema,
  "perf-issue": ModelSpecSchema,
  hillclimb: ModelSpecSchema,
  "judgment and prose": ModelSpecSchema,
  "swarm workers": ModelSpecSchema,
  "arena runners": z.array(ModelSpecSchema),
  "arena cross-judge pool": z.array(ModelSpecSchema),
  "interrogate reviewers": z.array(ModelSpecSchema),
});

export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export const AvailableModelSchema = z
  .strictObject({
    providerID: z.string(),
    modelID: z.string(),
    name: z.string(),
    family: z.string().optional(),
    variants: z.array(z.string()).readonly(),
  })
  .readonly();

export type AvailableModel = z.infer<typeof AvailableModelSchema>;

export const StoredSettingsSchema = z
  .object({
    revision: z.int().nonnegative(),
    budget: BudgetSchema,
    roles: RoleConfigSchema.optional(),
  })
  .readonly();

export type StoredSettings = z.infer<typeof StoredSettingsSchema>;

export interface OptionsOverride {
  readonly budget?: Budget;
  readonly roles?: Partial<RoleConfig>;
}

export function isSingleRoleKey(key: string): key is SingleRoleKey {
  return (SINGLE_ROLE_KEYS as readonly string[]).includes(key);
}

export function isListRoleKey(key: string): key is ListRoleKey {
  return (LIST_ROLE_KEYS as readonly string[]).includes(key);
}

export function isRoleKey(key: string): key is RoleKey {
  return isSingleRoleKey(key) || isListRoleKey(key);
}

export function targetEffortForRole(role: RoleKey, budget: Budget): EffortLevel {
  const baseIdx = EFFORT_LADDER.indexOf(ROLE_BASE_EFFORT[role]);
  const shifted = Math.min(EFFORT_LADDER.length - 1, baseIdx + BUDGET_STEP_OFFSET[budget]);
  return EFFORT_LADDER[shifted] ?? "low";
}

/**
 * Picks the highest reasoning variant at or below `target` along `xhigh > high > medium > low`.
 * Falls back to the lowest available ladder variant if all variants sit above `target`,
 * or `undefined` when the model exposes no ladder variants.
 */
export function pickVariantForEffort(variants: readonly string[], target: EffortLevel): string | undefined {
  if (variants.length === 0) return undefined;

  const byLower = new Map<string, string>();
  for (const variant of variants) {
    const key = variant.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, variant);
  }

  const targetIdx = EFFORT_LADDER.indexOf(target);
  for (let i = targetIdx; i < EFFORT_LADDER.length; i += 1) {
    const match = byLower.get(EFFORT_LADDER[i]!);
    if (match !== undefined) return match;
  }

  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    const match = byLower.get(EFFORT_LADDER[i]!);
    if (match !== undefined) return match;
  }

  return undefined;
}

/** Identifies the underlying model vendor for cross-vendor panel diversity. */
export function modelVendor(model: Pick<AvailableModel, "providerID" | "modelID" | "name" | "family">): string {
  const text = `${model.family ?? ""} ${model.modelID} ${model.name}`.toLowerCase();
  if (text.includes("claude") || text.includes("anthropic")) return "anthropic";
  if (/\bgpt\b|gpt-|codex|\bo[134]\b|openai/.test(text)) return "openai";
  if (text.includes("gemini") || text.includes("google")) return "google";
  if (text.includes("grok") || text.includes("xai")) return "xai";
  if (text.includes("deepseek")) return "deepseek";
  if (text.includes("mistral") || text.includes("devstral")) return "mistral";
  if (text.includes("qwen")) return "qwen";
  if (text.includes("llama") || text.includes("meta")) return "meta";
  return model.providerID.toLowerCase();
}

function extractVersionScore(text: string): number {
  const matches = text.match(/\b(\d+)(?:\.(\d+))?\b/g);
  if (matches === null) return 0;
  let best = 0;
  for (const token of matches) {
    const [majorRaw, minorRaw] = token.split(".");
    const major = Number(majorRaw);
    const minor = minorRaw !== undefined ? Number(minorRaw) : 0;
    // Ignore date stamps like 20250514 or context numbers like 200k.
    if (major > 20 || minor > 20) continue;
    const score = major * 10 + minor;
    if (score > best) best = score;
  }
  return best;
}

function scoreModel(model: AvailableModel): number {
  const vendor = modelVendor(model);
  const text = `${model.family ?? ""} ${model.modelID} ${model.name}`.toLowerCase();
  let score = 0;

  if (vendor === "anthropic") {
    score += 300;
    if (text.includes("opus")) score += 160;
    else if (text.includes("sonnet")) score += 110;
    else if (text.includes("haiku")) score += 30;
  } else if (vendor === "openai") {
    score += 290;
    if (text.includes("codex") || text.includes("gpt-5")) score += 150;
    else if (/\bo[34]\b/.test(text)) score += 120;
    else if (text.includes("gpt-4")) score += 70;
    if (text.includes("pro")) score += 20;
  } else if (vendor === "google") {
    score += 270;
    if (text.includes("pro")) score += 130;
    else if (text.includes("flash")) score += 70;
  } else if (vendor === "deepseek" || vendor === "xai") {
    score += 220;
  } else {
    score += 150;
  }

  score += extractVersionScore(text) * 2;

  if (/\b(mini|nano|lite|tiny|small|haiku)\b|flash-lite/.test(text)) score -= 60;
  if (/\b(preview|free)\b/.test(text)) score -= 5;

  const variantsLower = new Set(model.variants.map((v) => v.toLowerCase()));
  if (variantsLower.has("xhigh")) score += 18;
  else if (variantsLower.has("high")) score += 12;
  else if (variantsLower.has("medium")) score += 6;

  // Prefer direct first-party providers over aggregator proxies when scores tie.
  const provider = model.providerID.toLowerCase();
  if (provider === vendor || provider === "opencode") score += 8;

  return score;
}

function rankModels(availableModels: readonly AvailableModel[]): AvailableModel[] {
  return [...availableModels].sort((a, b) => {
    const diff = scoreModel(b) - scoreModel(a);
    if (diff !== 0) return diff;
    const providerDiff = a.providerID.localeCompare(b.providerID);
    if (providerDiff !== 0) return providerDiff;
    return a.modelID.localeCompare(b.modelID);
  });
}

function modelSpecForRole(model: AvailableModel, role: RoleKey, budget: Budget): string {
  const variant = pickVariantForEffort(model.variants, targetEffortForRole(role, budget));
  return formatModelSpec({ providerID: model.providerID, modelID: model.modelID, variant });
}

/**
 * Derives sensible per-role defaults from currently enabled OpenCode server models.
 * Panel roles prioritize cross-vendor diversity (up to 3 distinct vendors).
 */
export function computeDefaultRoles(availableModels: readonly AvailableModel[], budget: Budget): RoleConfig {
  const ranked = rankModels(availableModels);
  if (ranked.length === 0) {
    return {
      "feature, refactoring": INHERIT_PARENT,
      "bug-fix": INHERIT_PARENT,
      "perf-issue": INHERIT_PARENT,
      hillclimb: INHERIT_PARENT,
      "judgment and prose": INHERIT_PARENT,
      "swarm workers": INHERIT_PARENT,
      "arena runners": [INHERIT_PARENT, INHERIT_PARENT],
      "arena cross-judge pool": [],
      "interrogate reviewers": [INHERIT_PARENT, INHERIT_PARENT],
    };
  }

  const primary = ranked[0]!;

  // Pick top model per distinct vendor first for genuine cross-vendor diversity.
  const bestByVendor: AvailableModel[] = [];
  const seenVendors = new Set<string>();
  for (const model of ranked) {
    const vendor = modelVendor(model);
    if (seenVendors.has(vendor)) continue;
    seenVendors.add(vendor);
    bestByVendor.push(model);
  }

  const panelModels: AvailableModel[] = [...bestByVendor.slice(0, 3)];
  if (panelModels.length < 3) {
    const pickedKeys = new Set(panelModels.map((m) => `${m.providerID}/${m.modelID}`));
    for (const model of ranked) {
      if (panelModels.length >= 3) break;
      const key = `${model.providerID}/${model.modelID}`;
      if (pickedKeys.has(key)) continue;
      pickedKeys.add(key);
      panelModels.push(model);
    }
  }

  const judgeModels = bestByVendor.slice(0, 3);

  return {
    "feature, refactoring": modelSpecForRole(primary, "feature, refactoring", budget),
    "bug-fix": modelSpecForRole(primary, "bug-fix", budget),
    "perf-issue": modelSpecForRole(primary, "perf-issue", budget),
    hillclimb: modelSpecForRole(primary, "hillclimb", budget),
    "judgment and prose": modelSpecForRole(primary, "judgment and prose", budget),
    "swarm workers": modelSpecForRole(primary, "swarm workers", budget),
    "arena runners": panelModels.map((model) => modelSpecForRole(model, "arena runners", budget)),
    "arena cross-judge pool": judgeModels.map((model) => modelSpecForRole(model, "arena cross-judge pool", budget)),
    "interrogate reviewers": panelModels.map((model) => modelSpecForRole(model, "interrogate reviewers", budget)),
  };
}

function buildModelIndex(availableModels: readonly AvailableModel[]): Map<string, AvailableModel> {
  const index = new Map<string, AvailableModel>();
  for (const model of availableModels) {
    index.set(`${model.providerID}/${model.modelID}`, model);
  }
  return index;
}

function retargetSpec(spec: string, role: RoleKey, budget: Budget, index: ReadonlyMap<string, AvailableModel>): string {
  const parsed = parseModelSpec(spec);
  if (parsed === null || parsed === undefined) return spec;
  const model = index.get(`${parsed.providerID}/${parsed.modelID}`);
  if (model === undefined) return spec;
  const variant = pickVariantForEffort(model.variants, targetEffortForRole(role, budget));
  return formatModelSpec({ providerID: model.providerID, modelID: model.modelID, variant });
}

/**
 * Adjusts reasoning variants across all configured real models along the effort ladder
 * while preserving `inherit-parent` and any currently unavailable model entries.
 */
export function applyBudgetToRoles(
  roles: RoleConfig,
  availableModels: readonly AvailableModel[],
  budget: Budget,
): RoleConfig {
  const index = buildModelIndex(availableModels);
  return {
    "feature, refactoring": retargetSpec(roles["feature, refactoring"], "feature, refactoring", budget, index),
    "bug-fix": retargetSpec(roles["bug-fix"], "bug-fix", budget, index),
    "perf-issue": retargetSpec(roles["perf-issue"], "perf-issue", budget, index),
    hillclimb: retargetSpec(roles.hillclimb, "hillclimb", budget, index),
    "judgment and prose": retargetSpec(roles["judgment and prose"], "judgment and prose", budget, index),
    "swarm workers": retargetSpec(roles["swarm workers"], "swarm workers", budget, index),
    "arena runners": roles["arena runners"].map((spec) => retargetSpec(spec, "arena runners", budget, index)),
    "arena cross-judge pool": roles["arena cross-judge pool"].map((spec) =>
      retargetSpec(spec, "arena cross-judge pool", budget, index),
    ),
    "interrogate reviewers": roles["interrogate reviewers"].map((spec) =>
      retargetSpec(spec, "interrogate reviewers", budget, index),
    ),
  };
}

export function isModelSpecAvailable(spec: string, availableModels: readonly AvailableModel[]): boolean {
  const parsed = parseModelSpec(spec);
  if (parsed === null) return true;
  if (parsed === undefined) return false;
  const match = availableModels.find((m) => m.providerID === parsed.providerID && m.modelID === parsed.modelID);
  if (match === undefined) return false;
  if (parsed.variant !== undefined && !match.variants.includes(parsed.variant)) return false;
  return true;
}

/** Returns deduplicated real model specs in `roles` that are not currently available on the server. */
export function findUnavailableModels(roles: RoleConfig, availableModels: readonly AvailableModel[]): string[] {
  const index = buildModelIndex(availableModels);
  const missing: string[] = [];
  const seen = new Set<string>();

  const check = (spec: string): void => {
    const parsed = parseModelSpec(spec);
    if (parsed === null) return;
    if (parsed === undefined) {
      if (!seen.has(spec)) {
        seen.add(spec);
        missing.push(spec);
      }
      return;
    }
    const model = index.get(`${parsed.providerID}/${parsed.modelID}`);
    if (model === undefined || (parsed.variant !== undefined && !model.variants.includes(parsed.variant))) {
      if (!seen.has(spec)) {
        seen.add(spec);
        missing.push(spec);
      }
    }
  };

  for (const key of SINGLE_ROLE_KEYS) check(roles[key]);
  for (const key of LIST_ROLE_KEYS) {
    for (const spec of roles[key]) check(spec);
  }
  return missing;
}

export function validateRolesAgainstModels(
  roles: RoleConfig,
  availableModels: readonly AvailableModel[],
): { readonly valid: true } | { readonly valid: false; readonly message: string } {
  const index = buildModelIndex(availableModels);
  const errors: string[] = [];

  const check = (role: RoleKey, spec: string): void => {
    const parsed = parseModelSpec(spec);
    if (parsed === null) return;
    if (parsed === undefined) {
      errors.push(`${role}: invalid model spec "${spec}"`);
      return;
    }
    const model = index.get(`${parsed.providerID}/${parsed.modelID}`);
    if (model === undefined) {
      errors.push(`${role}: model "${parsed.providerID}/${parsed.modelID}" is not enabled on this server`);
      return;
    }
    if (parsed.variant !== undefined && !model.variants.includes(parsed.variant)) {
      const supported = model.variants.length > 0 ? model.variants.join(", ") : "none";
      errors.push(
        `${role}: variant "${parsed.variant}" is not supported by "${parsed.providerID}/${parsed.modelID}" (available: ${supported})`,
      );
    }
  };

  for (const key of SINGLE_ROLE_KEYS) check(key, roles[key]);
  for (const key of LIST_ROLE_KEYS) {
    for (const spec of roles[key]) check(key, spec);
  }

  if (errors.length > 0) {
    return { valid: false, message: errors.join("; ") };
  }
  return { valid: true };
}

/**
 * Reads optional initial overrides from plugin options (`opencode.jsonc`).
 * Saved storage settings take precedence once written.
 */
export function parseOptionsOverride(options: Readonly<Record<string, unknown>>): OptionsOverride {
  const budgetParsed = BudgetSchema.safeParse(options.budget);
  const budget = budgetParsed.success ? budgetParsed.data : undefined;

  let roles: Partial<RoleConfig> | undefined;
  const rawRoles = options.roles;
  if (rawRoles !== null && typeof rawRoles === "object" && !Array.isArray(rawRoles)) {
    const record = rawRoles as Record<string, unknown>;
    const overrides: Record<string, string | string[]> = {};
    for (const key of SINGLE_ROLE_KEYS) {
      const value = record[key];
      if (typeof value === "string") {
        const normalized = normalizeModelSpecInput(value);
        if (parseModelSpec(normalized) !== undefined) overrides[key] = normalized;
      }
    }
    for (const key of LIST_ROLE_KEYS) {
      const value = record[key];
      if (Array.isArray(value)) {
        const normalized = value
          .filter((item): item is string => typeof item === "string")
          .map(normalizeModelSpecInput);
        if (normalized.length === value.length && normalized.every((item) => parseModelSpec(item) !== undefined)) {
          overrides[key] = normalized;
        }
      }
    }
    if (Object.keys(overrides).length > 0) {
      roles = overrides as Partial<RoleConfig>;
    }
  }

  return { budget, roles };
}

export function mergeRoleOverrides(base: RoleConfig, overrides: Partial<RoleConfig> | undefined): RoleConfig {
  if (overrides === undefined) return base;
  return {
    "feature, refactoring": overrides["feature, refactoring"] ?? base["feature, refactoring"],
    "bug-fix": overrides["bug-fix"] ?? base["bug-fix"],
    "perf-issue": overrides["perf-issue"] ?? base["perf-issue"],
    hillclimb: overrides.hillclimb ?? base.hillclimb,
    "judgment and prose": overrides["judgment and prose"] ?? base["judgment and prose"],
    "swarm workers": overrides["swarm workers"] ?? base["swarm workers"],
    "arena runners": overrides["arena runners"] ? [...overrides["arena runners"]] : [...base["arena runners"]],
    "arena cross-judge pool": overrides["arena cross-judge pool"]
      ? [...overrides["arena cross-judge pool"]]
      : [...base["arena cross-judge pool"]],
    "interrogate reviewers": overrides["interrogate reviewers"]
      ? [...overrides["interrogate reviewers"]]
      : [...base["interrogate reviewers"]],
  };
}

export function parseStoredSettings(value: unknown): StoredSettings | undefined {
  const parsed = StoredSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function rolesEqual(a: RoleConfig, b: RoleConfig): boolean {
  for (const key of SINGLE_ROLE_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  for (const key of LIST_ROLE_KEYS) {
    if (a[key].length !== b[key].length) return false;
    for (let i = 0; i < a[key].length; i += 1) {
      if (a[key][i] !== b[key][i]) return false;
    }
  }
  return true;
}

export function formatRoleTable(budget: Budget, roles: RoleConfig): string {
  const effort = targetEffortForRole("feature, refactoring", budget);
  const lines = [
    `# budget: ${budget} (${effort})`,
    ...SINGLE_ROLE_KEYS.map((key) => `${key}: ${roles[key]}`),
    ...LIST_ROLE_KEYS.map((key) => `${key}: ${roles[key].join(", ")}`),
  ];
  return lines.join("\n");
}
