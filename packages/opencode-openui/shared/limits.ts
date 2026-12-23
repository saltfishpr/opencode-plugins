// Each limit has one owning layer. Protocol limits bound what crosses RPC, host, and disk boundaries.
// Evaluation limits bound parsing and expansion work. Render limits bound the projected card tree and UI work.
const RESPONSE_BYTES = 262_144;

export const PROTOCOL_LIMITS = {
  sourceChars: 64_000,
  inputBytes: 65_536,
  responseBytes: RESPONSE_BYTES,
  diagnosticChars: 1_000,
  actionSteps: 8,
  draftBytes: 8_192,
} as const;

export const EVALUATION_LIMITS = {
  tokens: 8_192,
  expressionDepth: 48,
  workUnits: 100_000,
  expandedTextBytes: RESPONSE_BYTES * 4,
} as const;

export const RENDER_LIMITS = {
  bindings: 64,
  optionsPerField: 128,
  displayNodes: 1_024,
  treeDepth: 40,
  childrenPerNode: 256,
  tableRows: 400,
  tableColumns: 32,
  chartPoints: 2_048,
  chartSeries: 32,
  textChars: 32_000,
  urlChars: 4_096,
  patternChars: 128,
} as const;
