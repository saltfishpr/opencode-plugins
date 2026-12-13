---
"@saltfishpr/opencode-acp": patch
---

Render ACP tool calls from their protocol fields: tool kind chooses the icon, locations become the row's target and per-file line hints, and content renders in protocol order. File diffs show as collapsed file rows with change counts and a line-level diff. GUI plugins can register a tool call renderer for a specific ACP agent ID.
