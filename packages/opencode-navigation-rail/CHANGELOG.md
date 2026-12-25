# @saltfishpr/opencode-navigation-rail

## 0.2.1

### Patch Changes

- e02e001: Hide the navigation rail while the inline Settings page is open, matching its behavior for modal dialogs.
- 5a6e43a: Fix the lingering long hover tick after the pointer leaves the navigation rail by right-anchoring ticks with `justify` instead of conditionally adding a spacer child.
- e9422b8: Upgrade to OpenCode SDK 2.6.6 and plugin contract 1.22 (Desktop >= 2.6.6), narrow GUI RPC capabilities to `server-rpc`, reuse built-in icons, add typed RPC/event generics, update project-session branch caches from `vcs.branch.updated`, and replace hand-drawn UI elements with native host controls and route APIs.

## 0.2.0

### Minor Changes

- 0e39eec: Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer with zero extra capabilities (`contract = "1.15"`).

  The rail now renders as a minimal borderless floating tick rail on the right side of the session timeline via `window.overlay`, with full conversation history loading, hover previews for prompts and latest assistant replies, pointer pass-through on empty space, automatic avoidance of right side panels, and active-turn highlighting via a longer tick.

## 0.1.2

### Patch Changes

- e3bbc2c: Center the navigation rail vertically in the session pane. Long conversations still have a scrollable rail that clears the session header.
- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5.
- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
