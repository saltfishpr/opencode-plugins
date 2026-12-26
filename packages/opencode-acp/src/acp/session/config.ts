import type {
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionModeState,
} from "@agentclientprotocol/sdk";

import type { ConfigOption, ConfigSelectGroup, ConfigSelectOption, SelectConfigOption } from "../types/public.js";

function textOrNull(value: string | null | undefined): string | null {
  return value ?? null;
}

function normalizeSelectOption(
  option: { value: string; name: string; description?: string | null },
  group: { id: string; name: string } | null,
): ConfigSelectOption {
  return {
    value: option.value,
    name: option.name,
    description: textOrNull(option.description),
    group,
  };
}

export function normalizeConfigOptions(options: readonly SessionConfigOption[] | null | undefined): ConfigOption[] {
  const normalized: ConfigOption[] = [];

  for (const option of options ?? []) {
    if (option.type === "boolean") {
      normalized.push({
        id: option.id,
        name: option.name,
        description: textOrNull(option.description),
        category: option.category ?? null,
        type: "boolean",
        currentValue: option.currentValue,
      });
      continue;
    }

    if (option.type !== "select") {
      continue;
    }

    const first = option.options[0];
    if (first !== undefined && "group" in first) {
      const rawGroups = option.options as SessionConfigSelectGroup[];
      const groups: ConfigSelectGroup[] = rawGroups.map((group) => ({
        id: group.group,
        name: group.name,
        options: group.options.map((entry) => normalizeSelectOption(entry, { id: group.group, name: group.name })),
      }));
      normalized.push({
        id: option.id,
        name: option.name,
        description: textOrNull(option.description),
        category: option.category ?? null,
        type: "select",
        currentValue: option.currentValue,
        options: groups.flatMap((group) => group.options),
        groups,
      });
      continue;
    }

    normalized.push({
      id: option.id,
      name: option.name,
      description: textOrNull(option.description),
      category: option.category ?? null,
      type: "select",
      currentValue: option.currentValue,
      options: (option.options as SessionConfigSelectOption[]).map((entry) => normalizeSelectOption(entry, null)),
      groups: null,
    });
  }

  return normalized;
}

export function findSelectOptionByCategory(
  options: readonly ConfigOption[],
  category: string,
): SelectConfigOption | undefined {
  const byCategory = options.find(
    (option): option is SelectConfigOption => option.type === "select" && option.category === category,
  );
  if (byCategory) {
    return byCategory;
  }
  // 兼容省略 category 仅以标准语义名作为 id 的 Agent，绝不覆盖显式声明了其他 category 的选项。
  return options.find(
    (option): option is SelectConfigOption =>
      option.type === "select" && option.category === null && option.id === category,
  );
}

export function deriveMode(
  hasConfigOptions: boolean,
  configOptions: readonly ConfigOption[],
  modes: SessionModeState | null,
): string | null {
  if (hasConfigOptions) {
    return findSelectOptionByCategory(configOptions, "mode")?.currentValue ?? null;
  }
  return modes?.currentModeId ?? null;
}

export function deriveModel(hasConfigOptions: boolean, configOptions: readonly ConfigOption[]): string | null {
  if (!hasConfigOptions) {
    return null;
  }
  return findSelectOptionByCategory(configOptions, "model")?.currentValue ?? null;
}

export function deriveThoughtLevel(hasConfigOptions: boolean, configOptions: readonly ConfigOption[]): string | null {
  if (!hasConfigOptions) {
    return null;
  }
  return findSelectOptionByCategory(configOptions, "thought_level")?.currentValue ?? null;
}
