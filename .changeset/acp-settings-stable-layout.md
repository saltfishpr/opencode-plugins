---
"@saltfishpr/opencode-acp": patch
---

Keep the **Settings › ACP** page from blanking while its first settings read is pending. The page no longer reads the settings resource before it has resolved, so its sections and disabled controls render immediately instead of disappearing on the host's Suspense boundary; values fill in when the settings arrive.
