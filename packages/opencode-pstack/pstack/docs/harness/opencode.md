# pstack in OpenCode

pstack skills use Cursor names. In OpenCode, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the bundled folder that holds `skills/`, `agents/`, and `docs/` (the exact path is injected into `<pstack-runtime>` whenever pstack is active). If a Cursor field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

## Tools

| Cursor | OpenCode |
| --- | --- |
| `Task` | Use the native `pstack_delegate` tool whenever a skill specifies `model`, `role`, `agent`, `readonly`, `worktree`, `branch`, `session_id`, `files`, or `background`. When spawning with session defaults and no extra options, OpenCode's built-in `subagent` tool also works. |
| `AskQuestion` | OpenCode's built-in `question` tool. If running non-interactively without `question`, ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | Use OpenCode's experimental `todowrite` tool if present in the session; otherwise maintain the checklist in your replies and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Call OpenCode's built-in `skill` tool with `{ id: "<name>" }`, or `read` `<pstack>/skills/<name>/SKILL.md` and follow it. Workflow skills are also registered as `/<name>` slash commands. |
| `cursor-team-kit` skills and agents | Bundled under `<pstack>/cursor-team-kit/`. Use its skills like pstack skills with the `skill` tool or `/<name>` slash commands (`/deslop`, `/control-cli`, `/control-ui`, `/verify-this`, `/pr-review-canvas`, `/fix-ci`, etc.), and delegate to its agents (`ci-watcher`, `thermo-nuclear-code-quality-review`) with `pstack_delegate({ agent })` or OpenCode's built-in `subagent`. |
| Open the `in-app browser` | Use OpenCode's built-in `browser` tool (or the project's existing browser harness) to open the URL. |
| `Cursor chats` / transcripts | Call the native `pstack_sessions` tool. Use `list` for recent sessions or direct child sessions (`parent_session_id`), and `read` for structured transcripts. Omit `session_id` to read the current session, page with `offset` and `max_messages`, and bound large output with `max_part_chars` and `max_chars`. Do not read Cursor transcript paths. |
| `Grep`, `Glob` | OpenCode's built-in `grep` and `glob` tools (or `bash` with `rg` when needed). |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| `subagent_type: generalPurpose` | `pstack_delegate({ agent: "general" })` (or `readonly: true` / `agent: "explore"` for read-only exploration). |
| `poteto-agent`, `comment-sicko` | Natively registered `poteto-agent` and `comment-sicko` subagents (`pstack_delegate({ agent: "poteto-agent" })` / `pstack_delegate({ agent: "comment-sicko" })`). Their default models stay synced with the `feature, refactoring` and `judgment and prose` roles. |
| `ci-watcher`, `thermo-nuclear-code-quality-review` | Natively registered `cursor-team-kit` subagents (`pstack_delegate({ agent: "ci-watcher" })` / `pstack_delegate({ agent: "thermo-nuclear-code-quality-review" })`). `ci-watcher` syncs with `swarm workers`; `thermo-nuclear-code-quality-review` syncs with `judgment and prose`. |
| The `model:` line in `poteto-agent`'s file | Holds an upstream Cursor slug. Never pass a Cursor slug to OpenCode APIs. Omit `model` to use `poteto-agent`'s synced role model, or pass `role` / an OpenCode `providerID/modelID#variant` spec to `pstack_delegate`. |
| `readonly: true` | `pstack_delegate({ readonly: true })`. Keeps MCP and read tools while denying `edit` permissions on the child session. Also tell the delegate not to mutate files via shell commands and verify `git status` afterward. |
| `readonly: false` | `pstack_delegate({ readonly: false })` (default). Keeps the session's MCP servers and edit permissions. |
| `environment: "cloud"` | `pstack_delegate({ worktree: true })` (or `worktree: { branch: "<b>" }` when `cloud_base_branch` is given). Creates an isolated git worktree via OpenCode's worktree API. |
| `environment: "local"` | Omit `worktree` (runs in the current workspace directory). |
| `cloud_base_branch: <b>` | Pass `worktree: { branch: "<b>" }` (or `worktree: true, branch: "<b>"`) to `pstack_delegate` and instruct the worker to base its changes on `<b>`. |
| `run_in_background: true` | Default behavior of `pstack_delegate` (`background: true`) and OpenCode's built-in `subagent`. Pass `background: false` only when you must block for the final result inline. |
| `resume` | `pstack_delegate({ session_id: "<sessionID>" })` or built-in `subagent({ sessionID: "<sessionID>" })`. |
| `file_attachments` | `pstack_delegate({ files: ["path/a", "path/b"] })` (and reference the paths in the prompt brief). |

Long-lived background processes started inside a subagent session (for example, a dev server or local preview server for `control-ui` or `pr-review-canvas`) should be launched with the `shell` tool's `persistent: true` option so they stay available after the subagent finishes and ignore `timeout`. The `shell` tool's foreground wait defaults to 2 minutes and caps at 10 minutes; with `background: true`, an optional explicit `timeout` stops the command. Clean up those processes when the task finishes.

## Models

| Cursor | OpenCode |
| --- | --- |
| `claude-`, `grok-`, `gpt-`, `gemini-*` Cursor slugs | Never send Cursor slugs to OpenCode APIs. OpenCode uses `providerID/modelID` or `providerID/modelID#variant` (for example `anthropic/claude-opus-4-6#high`). Pass `role` to `pstack_delegate` so the plugin resolves the configured OpenCode model automatically, or choose an enabled model reported by `pstack_config({ action: "list_models" })`. |
| `auto` or `inherit-parent` | `inherit-parent`. Runs the role on the parent session's model without overriding `model`. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | Managed natively by the `@saltfishpr/opencode-pstack` plugin via `pstack_config`, `/setup-pstack`, or OpenCode Desktop **Settings › pstack**. The static adapter summary lives in `<pstack-runtime>` or in pstack agent instructions and system prompt. The active 9-role table is synced into a `<pstack-models>` instruction entry for active pstack sessions. Call `pstack_config({ action: "get" })` for live values. Non-pstack sessions pay no token cost. |

## setup-pstack

In OpenCode, `/setup-pstack` configures the plugin's native model settings instead of writing `~/.cursor/rules/pstack-models.mdc`. Follow its steps with these changes:

- **Detect.** Call `pstack_config({ action: "list_models" })` to enumerate the server's real enabled models (`providerID/modelID` and their supported reasoning `variants`). Never write a model spec that is not returned by `list_models` (aside from `inherit-parent`).
- **Load current state.** Call `pstack_config({ action: "get" })` to read the current `budget`, `roles`, `defaults`, and any `unavailableModels`.
- **Budget & roles.** Use OpenCode's `question` tool to ask for the budget (`large`, `medium`, `small`) and any per-role or panel overrides. Call `pstack_config({ action: "apply_budget", budget })` to adjust reasoning variants along the ladder, or `pstack_config({ action: "set", budget, roles })` to save explicit role mappings.
- **Confirm.** Saving via `pstack_config` persists immediately and reloads `poteto-agent` / `comment-sicko`. Remind the user they can also edit these settings anytime in OpenCode Desktop under **Settings › pstack**.

## Paths

| Cursor | OpenCode |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `~/.config/opencode/skills/` (user/project skills with the same ID override bundled pstack skills). |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Bundled inside `<pstack>/` (exact path provided in `<pstack-runtime>`). |
| `.cursor/rules/`, `.cursor/rules/*.mdc`, always-applied rules | OpenCode does not read `.mdc` files automatically. Always-applied `cursor-team-kit` rules are bundled under `<pstack>/cursor-team-kit/rules/`; read them or copy them into `AGENTS.md` when the project wants them always applied. Model role configuration is handled natively via `pstack_config` / Desktop **Settings › pstack** (see Models). |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists locally. Read the bundled copy instead of fetching it from the web; give the user the GitHub URL only when sharing an external link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | Call the native `pstack_sessions` tool. `list` returns current workspace/project sessions (direct child sessions with `parent_session_id`); `read` returns structured transcripts with tool calls, inputs, outputs, errors, and shell output. Omit `session_id` for the current session; page with `offset` / `max_messages`; bound output with `max_part_chars` / `max_chars`. It enforces strict workspace scoping. |

## Session transcripts

Use `pstack_sessions` to replace Cursor's transcript files:

- Current run: `read({ action: "read" })` with no `session_id`. Use `older_offset` / `newer_offset` to page.
- Delegated agents: use `list({ action: "list", parent_session_id: "<session_id>" })` to list direct child sessions, then `read` each child.
- History: `list({ action: "list", days, search, limit })` returns top-level sessions plus `current_session_id`; read candidates with bounded output and delegate bulk reading to subagents.

## Cursor-only features

OpenCode has no Cursor Automations, active Bugbot triggers, Cursor Cloud agent dashboard, or built-in Cursor PR tool. When a step requires one, output one line in your reply: `Skipped in OpenCode: <step>. <reason>.`, then continue to the next step. Do not stop, ask, or retry. If a later step needs a value the skipped step would have produced (such as a URL or key), leave a clear placeholder and name it in that line.

| Cursor | OpenCode |
| --- | --- |
| Cursor Automations (routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, `SendToUser` secret requests, `benny`) | Skip with `Skipped in OpenCode: <step>. <reason>.` and continue. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads: triage them with `gh` as the skill instructs. Skip steps that actively trigger, wait for, or configure Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to `pstack_delegate({ worktree: true })` as in Subagent fields. Skip steps that require the Cursor Cloud dashboard or a remote Cursor Cloud VM. |
| Built-in PR tool | Use the forge CLI command named in the skill (such as `gh pr create`). That is not a skip, so emit no skip line. |
| Browser / UI verification | Use OpenCode's built-in `browser` tool (or the project's Playwright/verification harness) for real UI evidence. |
