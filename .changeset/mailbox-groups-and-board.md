---
"@saltfishpr/opencode-mailbox": minor
"@saltfishpr/opencode-pstack": minor
"@saltfishpr/opencode-acp": minor
---

Add explicit communication groups (`mailbox: { group }`) and per-group append-only boards (`post`, `board`, `read(post_)`) to `opencode-mailbox`, while keeping default `mailbox: true` behavior compatible.

- Replace the materialized `contacts` table with real-time reachability checks shared by `directory` and `send`, and add `groups`, `board_posts`, `board_receipts`, and `mailboxes.group_id` (schema version 4, rebuilt cleanly without migrating legacy databases).
- Enforce root-only group assignment, group name normalization, per-tree group limit (8), per-group active post limit (64), shared send/post rate quotas, idempotency, read receipts, and TTL cleanup.
- Extend `MailboxRpc` (`reserveSession` / `reserveMcp` `group` input/output and group error codes), native `mailbox` tool and ACP MCP schemas (`post`, `board`, `title`, `group`, `kind: "decision"`), and `pstack_delegate` / `acp_delegate` `mailbox` parameter to `boolean | { group: string }`.
- Require a `title` (1-120 characters) on `send` as well as `post`, persist it on `messages` (schema version 5), include it in `inbox` / `read` / `status`, and compare it for message idempotency.
- Harden group root checks with explicit `mailboxes.is_root` (schema version 6) and fail-closed parent-chain resolution, clean up unused groups on failed/released pending reservations, ignore expired board posts during idempotency checks, re-authenticate MCP batch items and re-read mailbox state on execution, validate reachable recipients before revealing send conflicts, enforce integer `after_seq` / `limit` with defensive truncation, and normalize `acp_delegate` follow-up group comparisons.
