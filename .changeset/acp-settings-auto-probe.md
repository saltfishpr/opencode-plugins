---
"@saltfishpr/opencode-acp": minor
---

Automatically probe enabled ACP agents in **Settings › ACP** so availability, selectable models, and configuration errors are visible without starting a task.

- Add a `probeAgent` RPC backed by lightweight summary-mode probing with caching, in-flight deduplication, timeouts, and redacted error summaries.
- Display per-agent status (`Checking…`, `Ready`, `Failed`, `Disabled`), a hoverable/focusable model count tooltip listing available models and the default model, and inline error details with full-text tooltips.
- Add manual re-check actions in the section header, failed agent rows, and the agent action menu, with graceful fallback when connected to older servers.
