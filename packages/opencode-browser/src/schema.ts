import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

interface EffectSchemaDocument {
  readonly schema: Record<string, unknown>;
  readonly definitions: Record<string, unknown>;
}

export interface EffectSchemaLike {
  readonly isSchema: (value: unknown) => boolean;
  readonly toJsonSchemaDocument: (
    schema: unknown,
    options?: { readonly onExcessProperty?: "error" | "ignore" },
  ) => EffectSchemaDocument;
  readonly decodeUnknownPromise: (schema: unknown) => (input: unknown) => Promise<unknown>;
}

/** Exact set of pure-read browser MCP tools (without the `browser_` prefix). */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "tabs_list",
  "frames",
  "snapshot",
  "find",
  "console",
  "network_list",
  "network_get",
  "files_list",
  "trace_analyze",
  "cpu_analyze",
  "heap_summary",
  "heap_query",
  "heap_object",
  "heap_compare",
]);

const EFFECT_SPECIFIER = "effect";

let effectSchemaPromise: Promise<EffectSchemaLike> | undefined;
const jsonSchemaCache = new WeakMap<object, Record<string, unknown>>();

function extractSchema(mod: unknown): EffectSchemaLike | undefined {
  if (typeof mod !== "object" || mod === null) return undefined;
  const candidate = (mod as { Schema?: unknown }).Schema;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const schema = candidate as Record<string, unknown>;
  if (
    typeof schema.isSchema === "function" &&
    typeof schema.toJsonSchemaDocument === "function" &&
    typeof schema.decodeUnknownPromise === "function"
  ) {
    return candidate as EffectSchemaLike;
  }
  return undefined;
}

/**
 * Lazily loads the host-shared `effect` `Schema` module without bundling a duplicate copy.
 * Tries dynamic ESM import first, then resolves `effect` relative to `@opencode/plugin`.
 */
export async function loadEffectSchema(): Promise<EffectSchemaLike> {
  if (effectSchemaPromise !== undefined) return effectSchemaPromise;
  effectSchemaPromise = (async () => {
    try {
      const mod: unknown = await import(EFFECT_SPECIFIER);
      const schema = extractSchema(mod);
      if (schema !== undefined) return schema;
    } catch {
      // Fall through to @opencode/plugin-relative resolution.
    }

    const pluginEntryUrl = import.meta.resolve("@opencode/plugin");
    const pluginEntryPath = pluginEntryUrl.startsWith("file:") ? fileURLToPath(pluginEntryUrl) : pluginEntryUrl;
    const pluginRequire = createRequire(pluginEntryPath);
    try {
      const mod: unknown = pluginRequire(EFFECT_SPECIFIER);
      const schema = extractSchema(mod);
      if (schema !== undefined) return schema;
    } catch {
      const effectEntryPath = pluginRequire.resolve(EFFECT_SPECIFIER);
      const mod: unknown = await import(pathToFileURL(effectEntryPath).href);
      const schema = extractSchema(mod);
      if (schema !== undefined) return schema;
    }

    throw new Error("Could not load Effect Schema from host runtime.");
  })().catch((error) => {
    effectSchemaPromise = undefined;
    throw error;
  });
  return effectSchemaPromise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseUriFragment(ref: string): string[] | undefined {
  if (!ref.startsWith("#/")) return undefined;
  try {
    return ref
      .slice(2)
      .split("/")
      .map((segment) => decodeURIComponent(segment).replace(/~1/g, "/").replace(/~0/g, "~"));
  } catch {
    return undefined;
  }
}

function canFlattenAllOf(allOf: ReadonlyArray<Record<string, unknown>>, parent: Record<string, unknown>): boolean {
  const seen = new Map<string, unknown>();
  for (const [key, value] of Object.entries(parent)) {
    if (key !== "allOf") seen.set(key, value);
  }
  return allOf.every((item) =>
    Object.entries(item).every(([key, value]) => {
      if (seen.has(key)) {
        // Effect 4.1 StructWithRest repeats `type: "object"` inside `allOf`; identical `type` values merge cleanly.
        return key === "type" && seen.get(key) === value;
      }
      seen.set(key, value);
      return true;
    }),
  );
}

function flattenAllOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(flattenAllOf);
  if (!isRecord(value)) return value;

  const integer = value.type === "integer";
  const schema = Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, item]) =>
          !integer ||
          !(
            (key === "minimum" && item === Number.MIN_SAFE_INTEGER) ||
            (key === "maximum" && item === Number.MAX_SAFE_INTEGER)
          ),
      )
      .map(([key, item]) => [key, flattenAllOf(item)]),
  );
  if (!Array.isArray(schema.allOf) || !schema.allOf.every(isRecord) || !canFlattenAllOf(schema.allOf, schema)) {
    return schema;
  }
  const { allOf, ...rest } = schema;
  return flattenAllOf({ ...Object.assign({}, ...allOf), ...rest });
}

function canMergeRecords(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return Object.keys(left).every((key) => !(key in right));
}

function inlineLocalReferences(
  value: unknown,
  definitions?: Record<string, unknown>,
  seen = new Set<string>(),
): unknown {
  if (Array.isArray(value)) return value.map((item) => inlineLocalReferences(item, definitions, seen));
  if (!isRecord(value)) return value;

  const localDefinitions = definitions ?? (isRecord(value.$defs) ? value.$defs : undefined);
  if (typeof value.$ref === "string" && localDefinitions !== undefined) {
    const tokens = parseUriFragment(value.$ref);
    const name = tokens?.length === 2 && tokens[0] === "$defs" ? tokens[1] : undefined;
    if (name !== undefined && !seen.has(name)) {
      const target = localDefinitions[name];
      if (target !== undefined) {
        const { $ref: _, ...rest } = value;
        const resolvedTarget = inlineLocalReferences(target, localDefinitions, new Set(seen).add(name));
        const resolvedSiblings = inlineLocalReferences(rest, localDefinitions, seen);
        if (!isRecord(resolvedTarget) || !isRecord(resolvedSiblings)) return resolvedTarget;
        if (canMergeRecords(resolvedTarget, resolvedSiblings)) return { ...resolvedTarget, ...resolvedSiblings };
        return { allOf: [resolvedTarget, resolvedSiblings] };
      }
    }
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, inlineLocalReferences(item, localDefinitions, seen)]),
  );
}

function hasLocalReference(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasLocalReference);
  if (!isRecord(value)) return false;
  if (typeof value.$ref === "string" && value.$ref.startsWith("#/$defs/")) return true;
  return Object.values(value).some(hasLocalReference);
}

function dropDefinitionsIfResolved(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const { $defs: _, ...rest } = value;
  if (hasLocalReference(rest)) return value;
  return rest;
}

function stripPropertyNames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPropertyNames);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "propertyNames") continue;
    result[key] = stripPropertyNames(item);
  }
  return result;
}

function normalizeJsonSchemaObject(raw: unknown): Record<string, unknown> {
  const flattened = flattenAllOf(raw);
  const inlined = inlineLocalReferences(flattened);
  const dropped = dropDefinitionsIfResolved(inlined);
  const stripped = stripPropertyNames(dropped);
  if (!isRecord(stripped)) {
    return { type: "object", properties: {} };
  }
  const result: Record<string, unknown> = { ...stripped };
  if (result.type === undefined) {
    result.type = "object";
  }
  if (result.type === "object" && !isRecord(result.properties)) {
    result.properties = {};
  }
  return result;
}

/**
 * Converts a host Effect 4.1 Schema (or plain JSON Schema fallback) into a normalized
 * MCP-compatible JSON Schema object.
 */
export async function effectSchemaToMcpJsonSchema(schema: unknown): Promise<Record<string, unknown>> {
  if (typeof schema === "object" && schema !== null) {
    const cached = jsonSchemaCache.get(schema);
    if (cached !== undefined) return cached;
  }

  let normalized: Record<string, unknown>;
  try {
    const effectSchema = await loadEffectSchema();
    if (effectSchema.isSchema(schema)) {
      const document = effectSchema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
      const combined =
        Object.keys(document.definitions).length === 0
          ? document.schema
          : { ...document.schema, $defs: document.definitions };
      normalized = normalizeJsonSchemaObject(combined);
    } else if (isRecord(schema)) {
      normalized = normalizeJsonSchemaObject(schema);
    } else {
      normalized = { type: "object", properties: {} };
    }
  } catch (error) {
    if (isRecord(schema)) {
      normalized = normalizeJsonSchemaObject(schema);
    } else {
      throw error;
    }
  }

  if (typeof schema === "object" && schema !== null) {
    jsonSchemaCache.set(schema, normalized);
  }
  return normalized;
}

/**
 * Validates and decodes raw MCP tool arguments against the tool's host Effect 4.1 Schema.
 */
export async function decodeToolInput(schema: unknown, rawInput: unknown): Promise<unknown> {
  const input = rawInput === undefined ? {} : rawInput;
  const effectSchema = await loadEffectSchema().catch(() => undefined);
  if (effectSchema !== undefined && effectSchema.isSchema(schema)) {
    return effectSchema.decodeUnknownPromise(schema)(input);
  }
  if (
    isRecord(schema) &&
    isRecord(schema["~standard"]) &&
    typeof (schema["~standard"] as { validate?: unknown }).validate === "function"
  ) {
    const result = await (
      schema["~standard"] as {
        validate: (
          v: unknown,
        ) =>
          | Promise<{ value?: unknown; issues?: ReadonlyArray<{ message: string }> }>
          | { value?: unknown; issues?: ReadonlyArray<{ message: string }> };
      }
    ).validate(input);
    if (result.issues && result.issues.length > 0) {
      throw new Error(result.issues.map((issue) => issue.message).join("; "));
    }
    return result.value;
  }
  return input;
}
