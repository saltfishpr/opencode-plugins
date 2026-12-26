---
"@saltfishpr/opencode-acp": minor
---

Show images referenced by ACP tool calls in the task timeline. Agent-specific behavior now lives in a pluggable adapter registry, and the built-in `agy` adapter projects read-file placeholders and offloaded image links into standard image content blocks, replaces placeholder text, and normalizes read tool locations and titles. Standard ACP agents keep the unmodified protocol timeline, while RPC and GUI image rendering stay unchanged.
