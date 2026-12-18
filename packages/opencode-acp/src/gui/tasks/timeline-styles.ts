export const META_TEXT = Object.freeze({ size: 11, color: "text-muted" as const, truncate: true });
export const META_MONO = Object.freeze({ size: 11, mono: true, color: "text-muted" as const, truncate: true });
export const ERROR_CARD_STYLE = Object.freeze({
  w: "full" as const,
  pad: 10,
  radius: 8,
  gap: 4,
  fill: "status-danger-bg" as const,
  border: "status-danger" as const,
  borderWidth: 1,
});
