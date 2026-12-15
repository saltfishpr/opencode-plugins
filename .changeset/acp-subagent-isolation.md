---
"@saltfishpr/opencode-acp": patch
---

Keep ACP tools and task context out of OpenCode subagent sessions. `acp_agents` and `acp_delegate` are no longer offered in subagent or unresolved sessions, delegation and background result injection require a primary session, and legacy `acp-tasks` instructions are removed from subagent sessions.
