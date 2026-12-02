---
"@saltfishpr/opencode-acp": patch
---

Deliver ACP elicitation through OpenCode's native request dock. Requests now survive window reloads, can be answered from any window, and are settled from host form events instead of a claim and polling bridge. Permission approvals share the same cancellation and cleanup path.

The native dock exposes Submit and Dismiss; Dismiss ends the request as an ACP `cancel`, and `decline` is reserved for schemas the plugin cannot represent.
