---
"@saltfishpr/opencode-browser": patch
---

When a subagent opens a new browser tab, notify only the affected ancestor sessions once with a silent notice instead of repeatedly rewriting instruction snapshots on open, navigate, close, or tab reconciliation. The notice is injected on the next step with an idempotent ID and metadata without waking idle sessions, and legacy `opencode-browser.subagent-tabs` instruction entries are cleaned up automatically.
