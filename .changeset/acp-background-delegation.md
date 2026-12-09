---
"@saltfishpr/opencode-acp": minor
---

Delegate tasks from an OpenCode session to external ACP agents in the background, and follow their progress in Desktop. The plugin uses the ACP Client SDK.

- Use `acp_agents` to list configured agents and probe available models and thinking levels on demand, with cached results.
- Use `acp_delegate` to start a background task. Pass its `task_id` to follow up or redirect a running task. Results return to the originating session. Stopping a task manually records the cancellation without starting a new turn.
- Bridge external ACP `session/request_permission` requests to OpenCode's native permission prompts with per-request isolation and automatic cancellation when tasks stop or sessions are deleted.
- Rebuild the Desktop ACP Settings page with multi-server switching, agent presets, masked environment variables, and log level controls.
- View or stop active tasks from the composer pill. Open **ACP tasks** in the side panel to switch between the task list and the live timeline in one tab. After a server restart, the panel can load past timelines from agents that support `session/load`.
