# @saltfishpr/opencode-tokenspeed

## 0.2.1

### Patch Changes

- e9422b8: Upgrade to OpenCode SDK 2.6.6 and plugin contract 1.22 (Desktop >= 2.6.6), narrow GUI RPC capabilities to `server-rpc`, reuse built-in icons, add typed RPC/event generics, update project-session branch caches from `vcs.branch.updated`, and replace hand-drawn UI elements with native host controls and route APIs.

## 0.2.0

### Minor Changes

- 0e39eec: Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0 while keeping the SolidJS TUI entrypoint. Requires OpenCode Desktop 2.6.0 or newer with zero extra capabilities (`contract = "1.15"`), and uses the Lucide `zap` icon on Desktop.

  Also avoid mixing server and client clocks when calculating finished-step token rates and ignore non-positive TTFT values.

## 0.1.2

### Patch Changes

- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5.

  This package uses icons added in 2.4.5, so its Desktop part requires OpenCode Desktop 2.4.5 or newer.

- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.
- cd8951c: Show each session's own tokens per second during tool execution, and keep concurrent sessions isolated.

  A step with output but no streamed deltas, such as a step that only writes tool arguments, now records its exact token rate when it ends. The indicator falls back to that rate before the previous turn's average, so a subagent that has not finished a turn yet stops showing `- tok/s`. All rate state stays keyed per session, so a main conversation and its subagents never share or inherit each other's numbers.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
