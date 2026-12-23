import { RENDER_LIMITS } from "./limits";

// Rune does not provide the browser URL constructor. Only pass unambiguous absolute network URLs to host services.
export function isWebUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > RENDER_LIMITS.urlChars || /[\s\\\x00-\x1f\x7f]/.test(value))
    return false;
  const match = /^https?:\/\/(\[[0-9a-f:]+\]|[a-z\d.-]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(value);
  if (!match || (match[2] !== undefined && Number(match[2]) > 65535)) return false;
  const host = match[1]!;
  if (host.startsWith("[")) {
    const addr = host.slice(1, -1);
    const halves = addr.split("::");
    const groups = halves.flatMap((part) => (part ? part.split(":") : []));
    return (
      halves.length <= 2 &&
      (halves.length === 2 ? groups.length < 8 : groups.length === 8) &&
      groups.every((g) => /^[a-f\d]{1,4}$/i.test(g))
    );
  }
  const labels = host.replace(/\.$/, "").split(".");
  if (labels.some((s) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(s))) return false;
  if (/^(?:\d+|0x[a-f0-9]+)$/i.test(labels[labels.length - 1]!))
    return labels.length === 4 && labels.every((s) => /^(?:0|[1-9]\d{0,2})$/.test(s) && Number(s) < 256);
  return host.length <= 254;
}
