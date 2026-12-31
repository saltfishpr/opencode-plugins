# @saltfishpr/opencode-acp

## 0.6.0

### Minor Changes

- 08c7e25: Add explicit communication groups (`mailbox: { group }`) and per-group append-only boards (`post`, `board`, `read(post_)`) to `opencode-mailbox`, while keeping default `mailbox: true` behavior compatible.

  - Replace the materialized `contacts` table with real-time reachability checks shared by `directory` and `send`, and add `groups`, `board_posts`, `board_receipts`, and `mailboxes.group_id` (schema version 4, rebuilt cleanly without migrating legacy databases).
  - Enforce root-only group assignment, group name normalization, per-tree group limit (8), per-group active post limit (64), shared send/post rate quotas, idempotency, read receipts, and TTL cleanup.
  - Extend `MailboxRpc` (`reserveSession` / `reserveMcp` `group` input/output and group error codes), native `mailbox` tool and ACP MCP schemas (`post`, `board`, `title`, `group`, `kind: "decision"`), and `pstack_delegate` / `acp_delegate` `mailbox` parameter to `boolean | { group: string }`.
  - Require a `title` (1-120 characters) on `send` as well as `post`, persist it on `messages` (schema version 5), include it in `inbox` / `read` / `status`, and compare it for message idempotency.
  - Harden group root checks with explicit `mailboxes.is_root` (schema version 6) and fail-closed parent-chain resolution, clean up unused groups on failed/released pending reservations, ignore expired board posts during idempotency checks, re-authenticate MCP batch items and re-read mailbox state on execution, validate reachable recipients before revealing send conflicts, enforce integer `after_seq` / `limit` with defensive truncation, and normalize `acp_delegate` follow-up group comparisons.

### Patch Changes

- Updated dependencies [ed2336e]
- Updated dependencies [08c7e25]
  - @saltfishpr/opencode-mailbox@0.4.0

## 0.5.0

### Minor Changes

- 24fefb6: Add a visible scrollbar and a jump-to-bottom button to the ACP task timeline. The scrollbar tracks the current position while scrolling, and the button returns the timeline to the latest output and resumes automatic bottom-following.

## 0.4.0

### Minor Changes

- 6bd9df4: Show images referenced by ACP tool calls in the task timeline. Agent-specific behavior now lives in a pluggable adapter registry, and the built-in `agy` adapter projects read-file placeholders and offloaded image links into standard image content blocks, replaces placeholder text, and normalizes read tool locations and titles. Standard ACP agents keep the unmodified protocol timeline, while RPC and GUI image rendering stay unchanged.

### Patch Changes

- f6a72db: Keep ACP task context out of session system instructions. Task list updates are now appended as per-step synthetic context messages, so task lifecycle changes no longer rewrite session instructions or invalidate the prompt prefix cache. Legacy `acp-tasks` instruction entries are cleaned up, compaction handling uses the compaction hook plus session context so the immediate post-compaction step re-emits the snapshot, session moves clear task context state so the next step rescans the shared task index, forked sessions receive a durable idempotent synthetic clearing notice, and task results are delivered as idempotent synthetic messages.
- 928540d: Breaking: redesign `MailboxRpc` and `MailboxStore`. The store now persists generic trees, mailboxes, bindings, credentials, contacts, messages, and audit events without ACP or native-specific fields. RPC methods are split into `reserveSession`, `activateSession`, `reserveMcp`, `activateMcp`, and `releaseMailbox` with structured error codes, and MCP reservations return a standard HTTP MCP configuration without exposing a bare token. Native resume reuses active mailboxes safely, forked sessions remove inherited mailbox instructions, and pending reservations are released on ACP failure or cancellation. Existing `mailbox.sqlite` schemas are discarded and recreated without migration.
- 928540d: Keep dynamic session context updates from invalidating the prompt prefix cache. Pstack now writes its runtime and model context through session instruction entries and agent instructions instead of modifying `system` on every request. ACP keeps `acp_delegate` tool descriptions static and only prunes ACP tools for confirmed subagent sessions. DeepSeek removes `websearch` and injects its native tools consistently across primary, compaction, and generate requests so auxiliary requests can reuse the same prompt prefix.
- Updated dependencies [8879cfc]
- Updated dependencies [928540d]
  - @saltfishpr/opencode-browser@0.2.1
  - @saltfishpr/opencode-mailbox@0.3.0

## 0.3.1

### Patch Changes

- 4c26f52: Keep password-masked environment variable value inputs from sharing pooled host editors with launch arguments and environment variable names, so reopening the agent edit dialog no longer renders those plain fields as masked dots.
- 945e8d4: Simplify the ACP task timeline by removing the red failure card for failed tool calls and rendering command tools with a single-line header and a native-style expandable Shell card with command and output copy buttons.
- e9422b8: Upgrade to OpenCode SDK 2.6.6 and plugin contract 1.22 (Desktop >= 2.6.6), narrow GUI RPC capabilities to `server-rpc`, reuse built-in icons, add typed RPC/event generics, update project-session branch caches from `vcs.branch.updated`, and replace hand-drawn UI elements with native host controls and route APIs.
- Updated dependencies [179c1a1]
- Updated dependencies [179c1a1]
  - @saltfishpr/opencode-browser@0.2.0
  - @saltfishpr/opencode-mailbox@0.2.0

## 0.3.0

### Minor Changes

- 0e39eec: Migrate the Desktop GUI to the OpenCode Desktop 2.6.0 native Psychoscript runtime (`./gui-experimental` now points to `gui/plugin.toml`) and update OpenCode SDK dependencies to 2.6.0. Requires OpenCode Desktop 2.6.0 or newer, declares the `server-write` capability, bundles English and Chinese locales, and drops the legacy SolidJS UI and `./tool-call-renderer` export.

  Add one-click copy buttons for user and agent timeline messages, export the `./rpc` contract (`./src/rpc.ts`), and include backward-compatible `settings` in mutation responses and `baseRevision` in timeline patches.

## 0.2.1

### Patch Changes

- 523dd2c: Keep ACP tools and task context out of OpenCode subagent sessions. `acp_agents` and `acp_delegate` are no longer offered in subagent or unresolved sessions, delegation and background result injection require a primary session, and legacy `acp-tasks` instructions are removed from subagent sessions.

## 0.2.0

### Minor Changes

- f01eba0: Delegate tasks from an OpenCode session to external ACP agents in the background, and follow their progress in Desktop. The plugin uses the ACP Client SDK.

  - Use `acp_agents` to list configured agents and probe available models and thinking levels on demand, with cached results.
  - Use `acp_delegate` to start a background task. Pass its `task_id` to follow up or redirect a running task. Results return to the originating session. Stopping a task manually records the cancellation without starting a new turn.
  - Bridge external ACP `session/request_permission` requests to OpenCode's native permission prompts with per-request isolation and automatic cancellation when tasks stop or sessions are deleted.
  - Rebuild the Desktop ACP Settings page with multi-server switching, agent presets, masked environment variables, and log level controls.
  - View or stop active tasks from the composer pill. Open **ACP tasks** in the side panel to switch between the task list and the live timeline in one tab. After a server restart, the panel can load past timelines from agents that support `session/load`.

- 426deda: Automatically probe enabled ACP agents in **Settings › ACP** so availability, selectable models, and configuration errors are visible without starting a task.

  - Add a `probeAgent` RPC backed by lightweight summary-mode probing with caching, in-flight deduplication, timeouts, and redacted error summaries.
  - Display per-agent status (`Checking…`, `Ready`, `Failed`, `Disabled`), a hoverable/focusable model count tooltip listing available models and the default model, and inline error details with full-text tooltips.
  - Add manual re-check actions in the section header, failed agent rows, and the agent action menu, with graceful fallback when connected to older servers.

### Patch Changes

- af95b28: Save oversized ACP task output to a temporary file on the OpenCode Server instead of truncating it inline. When the result body exceeds 16,000 UTF-16 code units, the background-result notification keeps a preview and reports the file path and total byte size.
- 4191fe0: Keep the **Settings › ACP** page from blanking while its first settings read is pending. The page no longer reads the settings resource before it has resolved, so its sections and disabled controls render immediately instead of disappearing on the host's Suspense boundary; values fill in when the settings arrive.
- 8089ec2: Render command tools in the ACP task timeline as a native-style shell card. Command calls show the agent's tool summary beside the tool name and, when expanded, only the command line and its output in one card with copy buttons, instead of the raw input and output payloads.
- d181c36: Fix a flicker in the ACP task timeline that could briefly hide the end of a streaming reply while Markdown was rendering.
- 39184cd: Show the ACP session context usage in the task detail header. The header displays the latest `used / size` token counts reported through `usage_update` and reveals the full numbers and cumulative cost in a tooltip. Usage is mirrored from the live session into the task record, so the value updates during a turn and stays visible after the task completes or the server restarts.
- d162820: Render ACP tool calls from their protocol fields: tool kind chooses the icon, locations become the row's target and per-file line hints, and content renders in protocol order. File diffs show as collapsed file rows with change counts and a line-level diff. GUI plugins can register a tool call renderer for a specific ACP agent ID.
- 968f281: Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5, and the ACP package aligns `@ai-sdk/provider` to 3.0.19 to match the SDK.
- 2a0293c: Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
- 5fe4335: Update the published plugins to OpenCode SDK 2.5.0. The client adds experimental MCP App resource and tool calls, which these plugins do not use. This update requires no plugin API migration and does not raise the documented minimum Desktop versions.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
