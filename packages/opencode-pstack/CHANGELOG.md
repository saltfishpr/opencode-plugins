# @saltfishpr/opencode-pstack

## 0.2.1

### Patch Changes

- 928540d: Breaking: redesign `MailboxRpc` and `MailboxStore`. The store now persists generic trees, mailboxes, bindings, credentials, contacts, messages, and audit events without ACP or native-specific fields. RPC methods are split into `reserveSession`, `activateSession`, `reserveMcp`, `activateMcp`, and `releaseMailbox` with structured error codes, and MCP reservations return a standard HTTP MCP configuration without exposing a bare token. Native resume reuses active mailboxes safely, forked sessions remove inherited mailbox instructions, and pending reservations are released on ACP failure or cancellation. Existing `mailbox.sqlite` schemas are discarded and recreated without migration.
- d2cafb5: Remove the `/poteto-mode on`, `off`, and `status` session-level persistent mode subcommands and their session instruction state. `/poteto-mode` now attaches the skill to the current message like other workflow commands; use the `Poteto` primary agent for always-on poteto-mode instructions.
- 928540d: Keep dynamic session context updates from invalidating the prompt prefix cache. Pstack now writes its runtime and model context through session instruction entries and agent instructions instead of modifying `system` on every request. ACP keeps `acp_delegate` tool descriptions static and only prunes ACP tools for confirmed subagent sessions. DeepSeek removes `websearch` and injects its native tools consistently across primary, compaction, and generate requests so auxiliary requests can reuse the same prompt prefix.
- Updated dependencies [928540d]
  - @saltfishpr/opencode-mailbox@0.3.0

## 0.2.0

### Minor Changes

- 99df8c4: 新增 `opencode-pstack`，把 Cursor 的 pstack 与 cursor-team-kit 工作流移植为 OpenCode 原生插件，提供 78 个内置 Skill、5 个原生 Agent、跨 Provider 多模型委派与 Desktop 角色模型配置页。

### Patch Changes

- Updated dependencies [179c1a1]
  - @saltfishpr/opencode-mailbox@0.2.0
