---
"@saltfishpr/opencode-quota-monitor": minor
---

Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer, declares the `server-write` capability and global `selection` store, and drops the legacy SolidJS UI and `effect` dependency.
