# @saltfishpr/opencode-deepseek-websearch

## 0.1.5

### Patch Changes

- 928540d: Keep dynamic session context updates from invalidating the prompt prefix cache. Pstack now writes its runtime and model context through session instruction entries and agent instructions instead of modifying `system` on every request. ACP keeps `acp_delegate` tool descriptions static and only prunes ACP tools for confirmed subagent sessions. DeepSeek removes `websearch` and injects its native tools consistently across primary, compaction, and generate requests so auxiliary requests can reuse the same prompt prefix.

## 0.1.4

### Patch Changes

- e9422b8: Upgrade to OpenCode SDK 2.6.6 and plugin contract 1.22 (Desktop >= 2.6.6), narrow GUI RPC capabilities to `server-rpc`, reuse built-in icons, add typed RPC/event generics, update project-session branch caches from `vcs.branch.updated`, and replace hand-drawn UI elements with native host controls and route APIs.

## 0.1.3

### Patch Changes

- 0e39eec: Update `@opencode/plugin` to 2.6.0. No plugin API migration is required and behavior is unchanged.

## 0.1.2

### Patch Changes

- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5.
- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
