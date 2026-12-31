# @saltfishpr/opencode-mailbox

## 0.4.0

### Minor Changes

- ed2336e: 原生会话在下次模型调用时收到合并的新私信提醒。提醒追加到会话历史末尾，保留已有消息前缀。回复只允许发给原发件人，使用同一幂等键重试时必须保持 `reply_to` 一致。
- 08c7e25: Add explicit communication groups (`mailbox: { group }`) and per-group append-only boards (`post`, `board`, `read(post_)`) to `opencode-mailbox`, while keeping default `mailbox: true` behavior compatible.

  - Replace the materialized `contacts` table with real-time reachability checks shared by `directory` and `send`, and add `groups`, `board_posts`, `board_receipts`, and `mailboxes.group_id` (schema version 4, rebuilt cleanly without migrating legacy databases).
  - Enforce root-only group assignment, group name normalization, per-tree group limit (8), per-group active post limit (64), shared send/post rate quotas, idempotency, read receipts, and TTL cleanup.
  - Extend `MailboxRpc` (`reserveSession` / `reserveMcp` `group` input/output and group error codes), native `mailbox` tool and ACP MCP schemas (`post`, `board`, `title`, `group`, `kind: "decision"`), and `pstack_delegate` / `acp_delegate` `mailbox` parameter to `boolean | { group: string }`.
  - Require a `title` (1-120 characters) on `send` as well as `post`, persist it on `messages` (schema version 5), include it in `inbox` / `read` / `status`, and compare it for message idempotency.
  - Harden group root checks with explicit `mailboxes.is_root` (schema version 6) and fail-closed parent-chain resolution, clean up unused groups on failed/released pending reservations, ignore expired board posts during idempotency checks, re-authenticate MCP batch items and re-read mailbox state on execution, validate reachable recipients before revealing send conflicts, enforce integer `after_seq` / `limit` with defensive truncation, and normalize `acp_delegate` follow-up group comparisons.

## 0.3.0

### Minor Changes

- 928540d: Breaking: redesign `MailboxRpc` and `MailboxStore`. The store now persists generic trees, mailboxes, bindings, credentials, contacts, messages, and audit events without ACP or native-specific fields. RPC methods are split into `reserveSession`, `activateSession`, `reserveMcp`, `activateMcp`, and `releaseMailbox` with structured error codes, and MCP reservations return a standard HTTP MCP configuration without exposing a bare token. Native resume reuses active mailboxes safely, forked sessions remove inherited mailbox instructions, and pending reservations are released on ACP failure or cancellation. Existing `mailbox.sqlite` schemas are discarded and recreated without migration.

## 0.2.0

### Minor Changes

- 179c1a1: 新增 `opencode-mailbox`，为委派的原生 subagent 与 ACP 任务提供可选的会话树隔离 Agent 邮箱。
