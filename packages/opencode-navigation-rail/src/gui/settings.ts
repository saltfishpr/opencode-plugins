const ui = require("@opencode/ui");

export const DEFAULT_OFFSET_X = 16;
export const MIN_OFFSET_X = 4;
export const MAX_OFFSET_X = 600;

export type DisplayMode = "ticks" | "compact";
export type VerticalAlign = "start" | "center" | "end";
export type MinTurns = 1 | 2 | 5 | 7;

export interface RailSettings {
  readonly enabled: boolean;
  readonly displayMode: DisplayMode;
  readonly verticalAlign: VerticalAlign;
  readonly minTurns: MinTurns;
  readonly showReplies: boolean;
}

export const DEFAULT_SETTINGS: RailSettings = Object.freeze({
  enabled: true,
  displayMode: "ticks",
  verticalAlign: "center",
  minTurns: 7,
  showReplies: true,
});

const VALID_MIN_TURNS: readonly MinTurns[] = [1, 2, 5, 7];

export function clampOffsetX(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_OFFSET_X;
  return Math.max(MIN_OFFSET_X, Math.min(MAX_OFFSET_X, Math.round(value)));
}

export function normalizeSettings(raw: unknown): RailSettings {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_SETTINGS;
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_SETTINGS.enabled;
  const displayMode: DisplayMode = obj.displayMode === "compact" ? "compact" : "ticks";
  const verticalAlign: VerticalAlign =
    obj.verticalAlign === "start" || obj.verticalAlign === "end" ? obj.verticalAlign : "center";
  const minTurns: MinTurns =
    typeof obj.minTurns === "number" && (VALID_MIN_TURNS as readonly number[]).includes(obj.minTurns)
      ? (obj.minTurns as MinTurns)
      : DEFAULT_SETTINGS.minTurns;
  const showReplies = typeof obj.showReplies === "boolean" ? obj.showReplies : DEFAULT_SETTINGS.showReplies;

  return { enabled, displayMode, verticalAlign, minTurns, showReplies };
}

export function buildSettingsEntries(i18n: I18nService): SettingEntry[] {
  return [
    {
      id: "navigation-rail-enabled",
      title: i18n.T("settings.enabled.title"),
      description: i18n.T("settings.enabled.description"),
      keywords: "rail turns timeline overlay show hide",
    },
    {
      id: "navigation-rail-display-mode",
      title: i18n.T("settings.displayMode.title"),
      description: i18n.T("settings.displayMode.description"),
      keywords: "ticks compact pills numbers density style",
    },
    {
      id: "navigation-rail-vertical-align",
      title: i18n.T("settings.verticalAlign.title"),
      description: i18n.T("settings.verticalAlign.description"),
      keywords: "align position top center bottom",
    },
    {
      id: "navigation-rail-min-turns",
      title: i18n.T("settings.minTurns.title"),
      description: i18n.T("settings.minTurns.description"),
      keywords: "threshold count turns short session",
    },
    {
      id: "navigation-rail-show-replies",
      title: i18n.T("settings.showReplies.title"),
      description: i18n.T("settings.showReplies.description"),
      keywords: "reply preview tooltip assistant summary",
    },
    {
      id: "navigation-rail-offset-x",
      title: i18n.T("settings.offsetX.title"),
      description: i18n.T("settings.offsetX.searchDescription"),
      keywords: "position left drag offset reset x",
    },
  ];
}

export interface SettingsPageRenderOptions {
  readonly settings: RailSettings;
  readonly offsetX: number;
  readonly updateSettings: (patch: Partial<RailSettings>) => void;
  readonly resetOffset: () => void;
}

export function renderSettingsPage(view: View, i18n: I18nService, options: SettingsPageRenderOptions): UiNode {
  const { settings, offsetX, updateSettings, resetOffset } = options;

  const displayOptions: UiSelectOption[] = [
    { value: "ticks", label: i18n.T("settings.displayMode.ticks") },
    { value: "compact", label: i18n.T("settings.displayMode.compact") },
  ];

  const alignOptions: UiSelectOption[] = [
    { value: "start", label: i18n.T("settings.verticalAlign.start") },
    { value: "center", label: i18n.T("settings.verticalAlign.center") },
    { value: "end", label: i18n.T("settings.verticalAlign.end") },
  ];

  const minTurnsOptions: UiSelectOption[] = VALID_MIN_TURNS.map((n) => ({
    value: String(n),
    label: i18n.T(`settings.minTurns.${n}`),
  }));

  return ui.col({ w: "full", gap: 32 }, [
    ui.settingsList({ key: "nav-rail-settings-display", title: i18n.T("settings.section.display") }, [
      ui.settingsRow(
        {
          id: "navigation-rail-enabled",
          title: i18n.T("settings.enabled.title"),
          description: i18n.T("settings.enabled.description"),
        },
        ui.switch({
          key: "nav-rail-enabled-switch",
          label: i18n.T("settings.enabled.title"),
          checked: settings.enabled,
          onChange: view.Handler((ev) => {
            if (typeof ev.checked === "boolean") {
              updateSettings({ enabled: ev.checked });
            }
          }),
        }),
      ),
      ui.settingsRow(
        {
          id: "navigation-rail-display-mode",
          title: i18n.T("settings.displayMode.title"),
          description: i18n.T("settings.displayMode.description"),
        },
        ui.select({
          key: "nav-rail-display-mode-select",
          label: i18n.T("settings.displayMode.title"),
          value: settings.displayMode,
          options: displayOptions,
          onChange: view.Handler((ev) => {
            if (ev.value === "ticks" || ev.value === "compact") {
              updateSettings({ displayMode: ev.value });
            }
          }),
        }),
      ),
      ui.settingsRow(
        {
          id: "navigation-rail-vertical-align",
          title: i18n.T("settings.verticalAlign.title"),
          description: i18n.T("settings.verticalAlign.description"),
        },
        ui.select({
          key: "nav-rail-vertical-align-select",
          label: i18n.T("settings.verticalAlign.title"),
          value: settings.verticalAlign,
          options: alignOptions,
          onChange: view.Handler((ev) => {
            if (ev.value === "start" || ev.value === "center" || ev.value === "end") {
              updateSettings({ verticalAlign: ev.value });
            }
          }),
        }),
      ),
      ui.settingsRow(
        {
          id: "navigation-rail-min-turns",
          title: i18n.T("settings.minTurns.title"),
          description: i18n.T("settings.minTurns.description"),
        },
        ui.select({
          key: "nav-rail-min-turns-select",
          label: i18n.T("settings.minTurns.title"),
          value: String(settings.minTurns),
          options: minTurnsOptions,
          onChange: view.Handler((ev) => {
            const parsed = Number(ev.value);
            if ((VALID_MIN_TURNS as readonly number[]).includes(parsed)) {
              updateSettings({ minTurns: parsed as MinTurns });
            }
          }),
        }),
      ),
      ui.settingsRow(
        {
          id: "navigation-rail-show-replies",
          title: i18n.T("settings.showReplies.title"),
          description: i18n.T("settings.showReplies.description"),
        },
        ui.switch({
          key: "nav-rail-show-replies-switch",
          label: i18n.T("settings.showReplies.title"),
          checked: settings.showReplies,
          onChange: view.Handler((ev) => {
            if (typeof ev.checked === "boolean") {
              updateSettings({ showReplies: ev.checked });
            }
          }),
        }),
      ),
    ]),
    ui.settingsList({ key: "nav-rail-settings-position", title: i18n.T("settings.section.position") }, [
      ui.settingsRow(
        {
          id: "navigation-rail-offset-x",
          title: i18n.T("settings.offsetX.title"),
          description: i18n.T("settings.offsetX.description", { x: offsetX }),
        },
        ui.row({ gap: 8, align: "center" }, [
          ui.badge({ text: `${offsetX} pt` }),
          ui.button({
            key: "nav-rail-offset-reset",
            text: i18n.T("settings.offsetX.reset"),
            variant: "ghost-muted",
            size: "small",
            disabled: offsetX === DEFAULT_OFFSET_X,
            onPress: view.Handler(() => {
              resetOffset();
            }),
          }),
        ]),
      ),
    ]),
  ]);
}
