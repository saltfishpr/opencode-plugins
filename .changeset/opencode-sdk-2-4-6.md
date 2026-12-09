---
"@saltfishpr/opencode-acp": patch
"@saltfishpr/opencode-deepseek-websearch": patch
"@saltfishpr/opencode-footer": patch
"@saltfishpr/opencode-navigation-rail": patch
"@saltfishpr/opencode-project-sessions": patch
"@saltfishpr/opencode-quota-monitor": patch
"@saltfishpr/opencode-tokenspeed": patch
---

Update the published plugins to OpenCode SDK 2.4.6. This release redesigns the artifact provider API around audiences, manifests, and receipts, and adds experimental endpoints for session context usage and the raw context index. OpenCode AI now uses `native` internally for provider metadata. Plugin model hooks still read `providerMetadata` and can set `native` to override it. The plugins require no API migration, and their minimum Desktop versions are unchanged.
