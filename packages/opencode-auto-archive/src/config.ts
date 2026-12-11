import { z } from "zod";

export const PLUGIN_ID = "opencode-auto-archive";
export const SETTINGS_KEY = "auto-archive/settings";

/** Day presets offered in Settings; a custom whole number is also accepted. */
export const IDLE_DAYS_PRESETS = [3, 7, 14, 30, 90] as const;
export const DEFAULT_IDLE_DAYS = 14;
export const MIN_IDLE_DAYS = 1;
export const MAX_IDLE_DAYS = 3650;

export const SettingsSchema = z
  .object({
    revision: z.int().nonnegative(),
    enabled: z.boolean(),
    idleDays: z.int().min(MIN_IDLE_DAYS).max(MAX_IDLE_DAYS),
  })
  .readonly();

export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  revision: 0,
  enabled: true,
  idleDays: DEFAULT_IDLE_DAYS,
};

/**
 * Reads the initial settings from plugin options, so a headless or remote
 * server can be configured entirely through `opencode.json`. Stored settings
 * saved from Desktop take precedence once they exist.
 */
export function settingsFromOptions(options: Readonly<Record<string, unknown>>): Settings {
  const enabled = typeof options.enabled === "boolean" ? options.enabled : DEFAULT_SETTINGS.enabled;
  const candidate = options.idleDays;
  const idleDays =
    typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= MIN_IDLE_DAYS &&
    candidate <= MAX_IDLE_DAYS
      ? candidate
      : DEFAULT_SETTINGS.idleDays;
  return { revision: 0, enabled, idleDays };
}

/** Tolerates values written by older or failing versions and falls back to defaults. */
export function parseStoredSettings(value: unknown): Settings {
  const parsed = SettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}
