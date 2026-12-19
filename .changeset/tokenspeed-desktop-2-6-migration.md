---
"@saltfishpr/opencode-tokenspeed": minor
---

Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0 while keeping the SolidJS TUI entrypoint. Requires OpenCode Desktop 2.6.0 or newer with zero extra capabilities (`contract = "1.15"`), and uses the Lucide `zap` icon on Desktop.

Also avoid mixing server and client clocks when calculating finished-step token rates and ignore non-positive TTFT values.
