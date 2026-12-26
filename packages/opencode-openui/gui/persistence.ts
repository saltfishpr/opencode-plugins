import { OPENUI_PROFILE } from "../shared/display";
import { isRecord } from "../shared/guards";
import { isValidInputs, utf8Length, type OpenUIInputs } from "../shared/inputs";
import { PROTOCOL_LIMITS } from "../shared/limits";
import { addressKey, type CardAddress } from "./history";
import hash from "./vendor/fast-sha256.js";

function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
        i++;
      } else code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else
      bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Uint8Array.from(bytes);
}

export function sha256(text: string): string {
  return Array.from(hash(utf8Bytes(text)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const prefix = (server: string, id: string) => `card-${sha256(JSON.stringify([server, id]))}-`;
const filename = (a: CardAddress, rev: string) =>
  prefix(a.serverKey, a.sessionId) + sha256(JSON.stringify([addressKey(a), rev])) + ".json";

export type LoadResult =
  | { kind: "missing" }
  | { kind: "ok"; inputs: OpenUIInputs; remember?: true; legacy?: true }
  | { kind: "corrupt"; detail: string }
  | { kind: "error"; detail: string };

export interface Persistence {
  load(address: CardAddress, sourceRevision: string): Promise<LoadResult>;
  save(
    address: CardAddress,
    sourceRevision: string,
    inputs: OpenUIInputs,
    current: () => boolean,
    remember?: boolean,
  ): Promise<void>;
  removeSession(server: string, id: string): Promise<void>;
}

export function createPersistence(app: AppService): Persistence {
  const writes = new Map<string, Promise<void>>();
  const root = app.PluginDataDir();
  function serial(path: string, operation: () => Promise<void>) {
    const pending = (writes.get(path) ?? Promise.resolve()).catch(() => {}).then(operation);
    writes.set(path, pending);
    return pending.finally(() => {
      if (writes.get(path) === pending) writes.delete(path);
    });
  }
  return {
    async load(address: CardAddress, sourceRevision: string): Promise<LoadResult> {
      if (!root) return { kind: "error", detail: "storage_unavailable" };
      const path = filename(address, sourceRevision);
      try {
        await writes.get(path)?.catch(() => {});
        const raw = await app.ReadDataFileAsync(path);
        if (raw == null) {
          const entries = await app.ListDataDirAsync();
          if (!entries || entries.some((entry) => entry.name === path))
            return { kind: "error", detail: "unreadable_record" };
          return { kind: "missing" };
        }
        if (utf8Length(raw) > PROTOCOL_LIMITS.responseBytes) return { kind: "corrupt", detail: "record_limit" };
        let record: unknown;
        try {
          record = JSON.parse(raw);
        } catch {
          return { kind: "corrupt", detail: "record_json" };
        }
        if (!isRecord(record) || (record.version !== 1 && record.version !== 2) || record.profile !== OPENUI_PROFILE)
          return { kind: "corrupt", detail: "record_version" };
        const legacy = record.version === 1;
        const hasRemember = !legacy && typeof record.remember === "boolean";
        const a = record.address;
        if (
          !isRecord(a) ||
          Object.keys(a).length !== 5 ||
          !Object.entries(address).every(([k, v]) => a[k] === v) ||
          record.sourceRevision !== sourceRevision ||
          Object.keys(record).length !== (hasRemember ? 6 : 5)
        )
          return { kind: "corrupt", detail: "record_identity" };
        if (!isValidInputs(record.inputs)) return { kind: "corrupt", detail: "record_inputs" };
        if (legacy) {
          // v1 had 16 explicit $var slots, each a string or exactly one slider handle.
          const entries = Object.entries(record.inputs);
          if (
            utf8Length(raw) > PROTOCOL_LIMITS.inputBytes ||
            entries.length > 16 ||
            !entries.every(
              ([key, v]) =>
                key.startsWith("$") &&
                ((typeof v === "string" && v.length <= 32_000) ||
                  (Array.isArray(v) && v.length === 1 && typeof v[0] === "number")),
            )
          )
            return { kind: "corrupt", detail: "record_inputs" };
        }
        return {
          kind: "ok",
          inputs: record.inputs,
          ...(legacy && { legacy: true }),
          ...(hasRemember && record.remember === true && { remember: true }),
        };
      } catch (error) {
        return { kind: "error", detail: error instanceof Error ? error.message : String(error) };
      }
    },
    save(address: CardAddress, sourceRevision: string, inputs: OpenUIInputs, current: () => boolean, remember = false) {
      const path = filename(address, sourceRevision);
      return serial(path, async () => {
        if (!current()) return;
        if (!isValidInputs(inputs)) throw new Error("record_inputs");
        const data = JSON.stringify({
          version: 2,
          profile: OPENUI_PROFILE,
          address,
          sourceRevision,
          inputs,
          ...(remember && { remember: true }),
        });
        if (!root || utf8Length(data) > PROTOCOL_LIMITS.responseBytes) throw new Error("record_limit");
        const result = await app.WriteDataFileAsync(path, data);
        if (!result.ok) throw new Error(result.error || "write_failed");
      });
    },
    async removeSession(server: string, id: string) {
      const start = prefix(server, id);
      const draining = [...writes].filter(([key]) => key.startsWith(start)).map(([, value]) => value);
      await Promise.allSettled(draining);
      for (const entry of (await app.ListDataDirAsync()) ?? []) {
        if (!entry.isDir && entry.name.startsWith(start) && /^[0-9a-f]{64}\.json$/.test(entry.name.slice(start.length)))
          await app.DeleteDataFileAsync(entry.name);
      }
    },
  };
}
