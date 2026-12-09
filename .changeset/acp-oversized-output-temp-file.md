---
"@saltfishpr/opencode-acp": patch
---

Save oversized ACP task output to a temporary file on the OpenCode Server instead of truncating it inline. When the result body exceeds 16,000 UTF-16 code units, the background-result notification keeps a preview and reports the file path and total byte size.
