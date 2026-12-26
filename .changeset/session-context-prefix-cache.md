---
"@saltfishpr/opencode-pstack": patch
"@saltfishpr/opencode-acp": patch
"@saltfishpr/opencode-deepseek-websearch": patch
---

Keep dynamic session context updates from invalidating the prompt prefix cache. Pstack now writes its runtime and model context through session instruction entries and agent instructions instead of modifying `system` on every request. ACP keeps `acp_delegate` tool descriptions static and only prunes ACP tools for confirmed subagent sessions. DeepSeek removes `websearch` and injects its native tools consistently across primary, compaction, and generate requests so auxiliary requests can reuse the same prompt prefix.
