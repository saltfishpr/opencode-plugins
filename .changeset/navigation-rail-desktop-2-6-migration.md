---
"@saltfishpr/opencode-navigation-rail": minor
---

Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update `@opencode/plugin` to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer with zero extra capabilities (`contract = "1.15"`).

The rail now renders as a minimal borderless floating tick rail on the right side of the session timeline via `window.overlay`, with full conversation history loading, hover previews for prompts and latest assistant replies, pointer pass-through on empty space, automatic avoidance of right side panels, and active-turn highlighting via a longer tick.
