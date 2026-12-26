---
"@saltfishpr/opencode-acp": patch
---

Keep ACP task context out of session system instructions. Task list updates are now appended as per-step synthetic context messages, so task lifecycle changes no longer rewrite session instructions or invalidate the prompt prefix cache. Legacy `acp-tasks` instruction entries are cleaned up, compaction handling uses the compaction hook plus session context so the immediate post-compaction step re-emits the snapshot, session moves clear task context state so the next step rescans the shared task index, forked sessions receive a durable idempotent synthetic clearing notice, and task results are delivered as idempotent synthetic messages.
