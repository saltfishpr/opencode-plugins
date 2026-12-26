---
"@saltfishpr/opencode-mailbox": minor
"@saltfishpr/opencode-pstack": patch
"@saltfishpr/opencode-acp": patch
---

Breaking: redesign `MailboxRpc` and `MailboxStore`. The store now persists generic trees, mailboxes, bindings, credentials, contacts, messages, and audit events without ACP or native-specific fields. RPC methods are split into `reserveSession`, `activateSession`, `reserveMcp`, `activateMcp`, and `releaseMailbox` with structured error codes, and MCP reservations return a standard HTTP MCP configuration without exposing a bare token. Native resume reuses active mailboxes safely, forked sessions remove inherited mailbox instructions, and pending reservations are released on ACP failure or cancellation. Existing `mailbox.sqlite` schemas are discarded and recreated without migration.
