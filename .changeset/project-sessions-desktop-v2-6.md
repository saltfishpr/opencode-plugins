---
"@saltfishpr/opencode-project-sessions": minor
---

Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native plugin runtime. The package now ships only `./gui-experimental` and requires OpenCode Desktop 2.6.0 or newer. It declares the `server-write` capability for archiving and deleting sessions and removing worktrees.

The navigator keeps the previous features: project grouping across servers, search, the All / Current project / Hidden scopes, archiving and deleting sessions, hiding, restoring and permanently deleting projects, session status, Git branch, and remembered expansion, row limits, scope and scroll position. The session list is now virtualized, and the search field handles `↑` / `↓` / `Enter` directly. "New session" opens a session draft in the project directory instead of creating an empty session. Browsing state saved by OpenCode Desktop 2.5.x is not migrated.
