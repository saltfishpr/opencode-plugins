---
"@saltfishpr/opencode-acp": patch
"@saltfishpr/opencode-deepseek-websearch": patch
"@saltfishpr/opencode-footer": patch
"@saltfishpr/opencode-navigation-rail": patch
"@saltfishpr/opencode-project-sessions": patch
"@saltfishpr/opencode-quota-monitor": patch
"@saltfishpr/opencode-tokenspeed": patch
---

Move the published plugins to OpenCode SDK 2.4.5. The plugin API used here is unchanged between 2.4.2 and 2.4.5, and the ACP package aligns `@ai-sdk/provider` to 3.0.19 to match the SDK.

Token Speed and Quota Monitor use icons added in 2.4.5, so their Desktop parts require OpenCode Desktop 2.4.5 or newer.
