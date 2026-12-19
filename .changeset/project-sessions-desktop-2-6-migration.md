---
"@saltfishpr/opencode-project-sessions": minor
---

Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer, declares the `server-write` capability for archiving or deleting sessions and removing worktrees, and stores browsing state (expansion, row limits, and scope; scroll position is no longer persisted) and hidden projects in plugin stores (`navigation` and `removedProjects`; browsing state saved by Desktop 2.5.x is not migrated).

Align project grouping with OpenCode (folding subdirectories, worktrees, sandboxes, and shared-remote clones into their canonical project), rename project removal to **Hide** / **Hidden** without confirmation, virtualize the session list with direct `↑` / `↓` / `Enter` keyboard navigation from the search input, and open a session draft on **New session** instead of creating an empty session immediately.
