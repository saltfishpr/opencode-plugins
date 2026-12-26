---
"@saltfishpr/opencode-acp": patch
---

Keep ACP task context out of session system instructions. Task list updates are now appended as per-step synthetic context messages, so task lifecycle changes no longer rewrite session instructions or invalidate the prompt prefix cache. Legacy `acp-tasks` instruction entries are cleaned up, compaction re-emits the snapshot, and forked sessions clear inherited task context.
