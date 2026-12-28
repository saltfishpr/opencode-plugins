# @saltfishpr/opencode-project-sessions

## 0.2.2

### Patch Changes

- 116a66c: Refresh the Project Sessions search field when its editor focus, selection, or IME composition changes, so clicking the search box shows the caret and typing works immediately.

## 0.2.1

### Patch Changes

- baf3d7a: Keep project worktrees when permanently deleting a project; only delete the project's sessions and leave the project directory, worktrees, Git branches, and project metadata untouched.
- e9422b8: Upgrade to OpenCode SDK 2.6.6 and plugin contract 1.22 (Desktop >= 2.6.6), narrow GUI RPC capabilities to `server-rpc`, reuse built-in icons, add typed RPC/event generics, update project-session branch caches from `vcs.branch.updated`, and replace hand-drawn UI elements with native host controls and route APIs.

## 0.2.0

### Minor Changes

- 0e39eec: Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer, declares the `server-write` capability for archiving or deleting sessions and removing worktrees, and stores browsing state (expansion, row limits, and scope; scroll position is no longer persisted) and hidden projects in plugin stores (`navigation` and `removedProjects`; browsing state saved by Desktop 2.5.x is not migrated).

  Align project grouping with OpenCode (folding subdirectories, worktrees, sandboxes, and shared-remote clones into their canonical project), rename project removal to **Hide** / **Hidden** without confirmation, virtualize the session list with direct `↑` / `↓` / `Enter` keyboard navigation from the search input, and open a session draft on **New session** instead of creating an empty session immediately.

## 0.1.2

### Patch Changes

- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5.
- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.
- e433037: Add a permanent delete action next to Restore under the Removed filter. Deleting a project removes all of its sessions, including archived, worktree and child sessions, force-removes its managed worktrees, and clears the hidden project record. The project directory, git branches and project metadata are left untouched.
- d3a9a05: Load each server's projects and first page of sessions in parallel. Locate the current session without waiting for all history to load. Older sessions continue to appear in the list and search results as they load. If loading fails, keep the available sessions and indicate that results may be incomplete.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
