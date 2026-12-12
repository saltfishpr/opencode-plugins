# @saltfishpr/opencode-project-sessions

## 0.1.2

### Patch Changes

- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5, and the ACP package aligns `@ai-sdk/provider` to 3.0.19 to match the SDK.

  Token Speed and Quota Monitor use icons added in 2.4.5, so their Desktop parts require OpenCode Desktop 2.4.5 or newer.

- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.
- e433037: Add a permanent delete action next to Restore under the Removed filter. Deleting a project removes all of its sessions, including archived, worktree and child sessions, force-removes its managed worktrees, and clears the hidden project record. The project directory, git branches and project metadata are left untouched.
- d3a9a05: Load each server's projects and first page of sessions in parallel. Locate the current session without waiting for all history to load. Older sessions continue to appear in the list and search results as they load. If loading fails, keep the available sessions and indicate that results may be incomplete.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
