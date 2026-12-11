---
"@saltfishpr/opencode-project-sessions": patch
---

Add a permanent delete action next to Restore under the Removed filter. Deleting a project removes all of its sessions, including archived, worktree and child sessions, force-removes its managed worktrees, and clears the hidden project record. The project directory, git branches and project metadata are left untouched.
