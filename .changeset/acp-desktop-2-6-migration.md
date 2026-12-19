---
"@saltfishpr/opencode-acp": minor
---

Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update OpenCode SDK dependencies to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer, declares the `server-write` capability, bundles English and Chinese locales, and drops the legacy SolidJS UI and `./tool-call-renderer` export.

Add one-click copy buttons for user and agent timeline messages, export the `./rpc` contract (`./src/rpc.ts`), and include backward-compatible `settings` in mutation responses and `baseRevision` in timeline patches.
