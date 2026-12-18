const HOT_STATE_VERSION = 1;
const MAX_HOT_SELECTED_ENTRIES = 64;
const MAX_HOT_EXPANDED_ENTRIES = 512;
const MAX_HOT_KEY_LENGTH = 1024;
const MAX_HOT_ID_LENGTH = 512;

export interface AcpHotState {
  readonly version: typeof HOT_STATE_VERSION;
  readonly selectedBySession: Record<string, string>;
  readonly expandedState: Record<string, boolean>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeHotKey(key: string, maxLength: number): boolean {
  return (
    key.length > 0 && key.length <= maxLength && key !== "__proto__" && key !== "constructor" && key !== "prototype"
  );
}

function isHotTaskId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_HOT_ID_LENGTH;
}

export function serializeHotState(
  selectedBySession: ReadonlyMap<string, string | null>,
  expandedState: ReadonlyMap<string, boolean>,
): AcpHotState {
  const selected: Record<string, string> = {};
  let selectedCount = 0;
  for (const [sessionKey, taskId] of selectedBySession) {
    if (selectedCount >= MAX_HOT_SELECTED_ENTRIES) break;
    if (isSafeHotKey(sessionKey, MAX_HOT_ID_LENGTH) && isHotTaskId(taskId)) {
      selected[sessionKey] = taskId;
      selectedCount += 1;
    }
  }

  const expanded: Record<string, boolean> = {};
  let expandedCount = 0;
  for (const [key, value] of expandedState) {
    if (expandedCount >= MAX_HOT_EXPANDED_ENTRIES) break;
    if (isSafeHotKey(key, MAX_HOT_KEY_LENGTH) && typeof value === "boolean") {
      expanded[key] = value;
      expandedCount += 1;
    }
  }

  return {
    version: HOT_STATE_VERSION,
    selectedBySession: selected,
    expandedState: expanded,
  };
}

export function parseHotState(raw: unknown) {
  if (!isPlainRecord(raw) || raw.version !== HOT_STATE_VERSION) return undefined;

  const selectedBySession = new Map<string, string>();
  const expandedState = new Map<string, boolean>();

  if (isPlainRecord(raw.selectedBySession)) {
    for (const sessionKey of Object.keys(raw.selectedBySession)) {
      if (selectedBySession.size >= MAX_HOT_SELECTED_ENTRIES) break;
      if (!isSafeHotKey(sessionKey, MAX_HOT_ID_LENGTH)) continue;
      const taskId = raw.selectedBySession[sessionKey];
      if (!isHotTaskId(taskId)) continue;
      selectedBySession.set(sessionKey, taskId);
    }
  }

  if (isPlainRecord(raw.expandedState)) {
    for (const key of Object.keys(raw.expandedState)) {
      if (expandedState.size >= MAX_HOT_EXPANDED_ENTRIES) break;
      if (!isSafeHotKey(key, MAX_HOT_KEY_LENGTH)) continue;
      const value = raw.expandedState[key];
      if (typeof value !== "boolean") continue;
      expandedState.set(key, value);
    }
  }

  return { selectedBySession, expandedState };
}
