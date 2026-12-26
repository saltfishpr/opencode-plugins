---
"@saltfishpr/opencode-pstack": patch
---

Remove the `/poteto-mode on`, `off`, and `status` session-level persistent mode subcommands and their session instruction state. `/poteto-mode` now attaches the skill to the current message like other workflow commands; use the `Poteto` primary agent for always-on poteto-mode instructions.
