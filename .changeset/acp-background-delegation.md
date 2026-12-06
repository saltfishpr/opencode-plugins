---
"@saltfishpr/opencode-acp": minor
---

Rebuild the ACP plugin on the ACP Client SDK, replacing the legacy provider integration with background agent delegation and a dedicated Desktop task workflow.

- Add the `acp_agents` tool (static configuration listing with on-demand cached model and thinking level probing) and the `acp_delegate` tool (non-blocking background execution, `task_id` follow-ups, queued result delivery on completion/failure, and silent enqueue when manually stopped).
- Bridge external ACP `session/request_permission` requests to OpenCode's native permission prompts with per-request isolation and automatic cancellation when tasks stop or sessions are deleted.
- Rebuild the Desktop ACP Settings page with multi-server switching, agent presets, masked environment variables, and log level controls.
- Add a `ComposerPill` for running tasks, an "ACP tasks" entry directly below "Open file" in the side panel's New Tab view, and a single-tab in-place task list and live-first timeline view powered by incremental SSE patches and on-demand `session/load` history recovery after server restarts.
