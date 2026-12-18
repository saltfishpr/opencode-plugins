export type BuiltinId = "server" | "path" | "branch";

export type FooterSide = "left" | "right";

export interface ItemMove {
  id: BuiltinId;
  side: FooterSide;
  target?: { id: BuiltinId; placement: "before" | "after" };
}

export interface ItemConfig {
  enabled: boolean;
  side: FooterSide;
}

export interface DisplayState {
  enabled: boolean;
  fontSize: number;
  height: number;
  items: Record<BuiltinId, ItemConfig>;
  order: {
    left: BuiltinId[];
    right: BuiltinId[];
  };
}

export const BUILTIN_IDS: readonly BuiltinId[] = ["server", "path", "branch"];

export const FONT_SIZES: readonly number[] = [10, 11, 12, 13];

export const HEIGHTS: readonly number[] = [24, 28, 32, 36];

export function createInitialDisplay(): DisplayState {
  return {
    enabled: true,
    fontSize: 11,
    height: 24,
    items: {
      server: { enabled: true, side: "left" },
      path: { enabled: true, side: "left" },
      branch: { enabled: true, side: "left" },
    },
    order: {
      left: ["server", "path", "branch"],
      right: [],
    },
  };
}

export function isBuiltinId(value: unknown): value is BuiltinId {
  return value === "server" || value === "path" || value === "branch";
}

function isSide(value: unknown): value is FooterSide {
  return value === "left" || value === "right";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function buildSideOrder(rawOrder: unknown, items: Record<BuiltinId, ItemConfig>, side: FooterSide): BuiltinId[] {
  const result: BuiltinId[] = [];
  const seen = new Set<BuiltinId>();

  if (Array.isArray(rawOrder)) {
    for (const candidate of rawOrder) {
      if (!isBuiltinId(candidate) || seen.has(candidate)) continue;
      if (items[candidate].side !== side) continue;
      seen.add(candidate);
      result.push(candidate);
    }
  }

  for (const id of BUILTIN_IDS) {
    if (seen.has(id)) continue;
    if (items[id].side !== side) continue;
    seen.add(id);
    result.push(id);
  }

  return result;
}

/**
 * Normalizes persisted store data, migrating v2.4 legacy shapes cleanly.
 */
export function normalizeDisplay(raw: unknown): DisplayState {
  const fallback = createInitialDisplay();
  const obj = asRecord(raw);
  if (!obj) return fallback;

  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : fallback.enabled;
  const fontSize =
    typeof obj.fontSize === "number" && FONT_SIZES.includes(obj.fontSize) ? obj.fontSize : fallback.fontSize;
  const height = typeof obj.height === "number" && HEIGHTS.includes(obj.height) ? obj.height : fallback.height;

  const rawItems = asRecord(obj.items);
  const items: Record<BuiltinId, ItemConfig> = {
    server: { ...fallback.items.server },
    path: { ...fallback.items.path },
    branch: { ...fallback.items.branch },
  };

  for (const id of BUILTIN_IDS) {
    const rawOverride = asRecord(rawItems?.[id]);
    const legacyEnabled = typeof obj[id] === "boolean" ? (obj[id] as boolean) : undefined;
    const itemEnabled =
      typeof rawOverride?.enabled === "boolean"
        ? rawOverride.enabled
        : legacyEnabled !== undefined
          ? legacyEnabled
          : fallback.items[id].enabled;
    const itemSide = isSide(rawOverride?.side) ? rawOverride.side : fallback.items[id].side;
    items[id] = { enabled: itemEnabled, side: itemSide };
  }

  const rawOrder = asRecord(obj.order);
  const order = {
    left: buildSideOrder(rawOrder?.left, items, "left"),
    right: buildSideOrder(rawOrder?.right, items, "right"),
  };

  return { enabled, fontSize, height, items, order };
}

export function getOrderedIds(state: DisplayState, side: FooterSide): readonly BuiltinId[] {
  return state.order[side];
}

export function isCustomized(state: DisplayState): boolean {
  const initial = createInitialDisplay();
  if (state.enabled !== initial.enabled) return true;
  if (state.fontSize !== initial.fontSize) return true;
  if (state.height !== initial.height) return true;

  for (const id of BUILTIN_IDS) {
    if (state.items[id].enabled !== initial.items[id].enabled) return true;
    if (state.items[id].side !== initial.items[id].side) return true;
  }

  if (state.order.left.length !== initial.order.left.length) return true;
  if (state.order.right.length !== initial.order.right.length) return true;
  for (let i = 0; i < initial.order.left.length; i += 1) {
    if (state.order.left[i] !== initial.order.left[i]) return true;
  }
  return false;
}

function cloneDisplay(state: DisplayState): DisplayState {
  return {
    enabled: state.enabled,
    fontSize: state.fontSize,
    height: state.height,
    items: {
      server: { ...state.items.server },
      path: { ...state.items.path },
      branch: { ...state.items.branch },
    },
    order: {
      left: [...state.order.left],
      right: [...state.order.right],
    },
  };
}

export function setFooterEnabled(state: DisplayState, enabled: boolean): DisplayState {
  if (state.enabled === enabled) return state;
  const next = cloneDisplay(state);
  next.enabled = enabled;
  return next;
}

export function setFontSize(state: DisplayState, fontSize: number): DisplayState {
  if (!FONT_SIZES.includes(fontSize) || state.fontSize === fontSize) return state;
  const next = cloneDisplay(state);
  next.fontSize = fontSize;
  return next;
}

export function setHeight(state: DisplayState, height: number): DisplayState {
  if (!HEIGHTS.includes(height) || state.height === height) return state;
  const next = cloneDisplay(state);
  next.height = height;
  return next;
}

export function setItemEnabled(state: DisplayState, id: BuiltinId, enabled: boolean): DisplayState {
  if (state.items[id].enabled === enabled) return state;
  const next = cloneDisplay(state);
  next.items[id].enabled = enabled;
  return next;
}

export function moveItem(state: DisplayState, { id, side, target }: ItemMove): DisplayState {
  if (target && (target.id === id || state.items[target.id].side !== side)) return state;
  const next = cloneDisplay(state);
  const source = next.order[next.items[id].side];
  source.splice(source.indexOf(id), 1);
  next.items[id].side = side;
  const order = next.order[side];
  if (target) {
    const index = order.indexOf(target.id);
    order.splice(target.placement === "before" ? index : index + 1, 0, id);
  } else {
    order.push(id);
  }
  return next;
}
