# @saltfishpr/opencode-acp

## 0.2.0

### Minor Changes

- 70fa7e6: Keep each conversation on the provider it started with. Once a chat has a message, an ACP chat only accepts models from the same ACP provider, and a native chat cannot switch to an ACP model; an incompatible selection is restored with a notice. If the ACP provider is later disabled or removed, the conversation becomes read-only. Start a new conversation to change providers.

### Patch Changes

- ca41c3b: Deliver ACP elicitation through OpenCode's native request dock. Requests now survive window reloads, can be answered from any window, and are settled from host form events instead of a claim and polling bridge. Permission approvals share the same cancellation and cleanup path.

  The native dock exposes Submit and Dismiss; Dismiss ends the request as an ACP `cancel`, and `decline` is reserved for schemas the plugin cannot represent.

## 0.1.1

### Patch Changes

- 69dfdc1: Republish 0.1.1 to validate trusted publishing.
