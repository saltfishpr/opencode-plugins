---
"@saltfishpr/opencode-acp": minor
---

Keep each conversation on the provider it started with. Once a chat has a message, an ACP chat only accepts models from the same ACP provider, and a native chat cannot switch to an ACP model; an incompatible selection is restored with a notice. If the ACP provider is later disabled or removed, the conversation becomes read-only. Start a new conversation to change providers.
