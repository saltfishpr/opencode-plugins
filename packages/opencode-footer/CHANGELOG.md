# @saltfishpr/opencode-footer

## 0.3.0

### Minor Changes

- cd6d491: Replace the move buttons in Footer settings with drag handles. Drag items vertically within each side to preview the new order, then release to save or press Escape to cancel. You can also focus a handle and reorder with the arrow keys.

## 0.2.0

### Minor Changes

- 5ca80ef: Expose a plugin extension API via `@saltfishpr/opencode-footer/contract` so other OpenCode Desktop GUI plugins can register items in the footer.

  - Export the `FooterItem` registry (`opencode-footer.item`) for contributing custom UI items with default `side` (`"left"` / `"right"`), `order`, `visibility`, and optional `preview`, wrapped in per-item `ErrorBoundary` isolation.
  - Export and provide the `Footer` contract (`opencode-footer`) so other plugins can detect footer availability for fallback rendering and read reactive `isEnabled(id)` and `side(id)` state.
  - Upgrade the footer layout to left/right sides and extend Settings › Footer so users can toggle, move between left and right, reorder, and reset all built-in and plugin-registered items while keeping existing display settings compatible.

### Patch Changes

- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5, and the ACP package aligns `@ai-sdk/provider` to 3.0.19 to match the SDK.

  Token Speed and Quota Monitor use icons added in 2.4.5, so their Desktop parts require OpenCode Desktop 2.4.5 or newer.

- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
