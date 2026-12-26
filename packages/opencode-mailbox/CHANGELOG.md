# @saltfishpr/opencode-mailbox

## 0.3.0

### Minor Changes

- 928540d: Breaking: redesign `MailboxRpc` and `MailboxStore`. The store now persists generic trees, mailboxes, bindings, credentials, contacts, messages, and audit events without ACP or native-specific fields. RPC methods are split into `reserveSession`, `activateSession`, `reserveMcp`, `activateMcp`, and `releaseMailbox` with structured error codes, and MCP reservations return a standard HTTP MCP configuration without exposing a bare token. Native resume reuses active mailboxes safely, forked sessions remove inherited mailbox instructions, and pending reservations are released on ACP failure or cancellation. Existing `mailbox.sqlite` schemas are discarded and recreated without migration.

## 0.2.0

### Minor Changes

- 179c1a1: 新增 `opencode-mailbox`，为委派的原生 subagent 与 ACP 任务提供可选的会话树隔离 Agent 邮箱。
