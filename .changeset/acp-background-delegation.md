---
"@saltfishpr/opencode-acp": minor
---

Add background ACP task delegation as a core capability via the `acp_agents` and `acp_delegate` tools. Native OpenCode sessions can list available ACP agents, launch background ACP tasks, send follow-ups or steer running tasks by `taskID`, and receive queued `<background-result kind="acp_task">` reports without interrupting the active turn. Permission approvals and elicitation forms from background tasks route to the parent session's native approval and form docks, and a new ACP Tasks composer pill and side panel show live task status, streaming output, tool calls, and cancellation controls.

Block native OpenCode subagents from using ACP providers and isolate child and native-pinned sessions from whole-session ACP hydration so rebuilding an ACP session can never replace or delete a parent or native conversation.
