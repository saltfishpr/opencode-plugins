---
title: ACP Elicitation Native Delivery - Plan
type: fix
date: 2026-12-02
topic: acp-elicitation-native-delivery
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# ACP Elicitation Native Delivery - Plan

## Goal Capsule

- **Objective:** A person can answer an ACP agent's input request from the current OpenCode session's native request dock, from any Desktop window, and the agent receives the answer or cancellation even if the window that created the request closes.
- **Means:** Reuse the host's `mcp-elicitation` request path and native elicitation dock (KTD1, KTD2).
- **Product authority:** The plugin owns the ACP-to-host mapping; OpenCode Desktop owns form rendering, form validation, and the user's submit/dismiss actions.
- **Execution profile:** One pull request. Four implementation units. `ce-work` finishes and ships the work.
- **Stop conditions:** Stop if the host rejects session-scoped `mcp-elicitation` forms, or if server plugins do not receive `form.replied` and `form.cancelled`. Either invalidates the approach.
- **Product Contract preservation:** changed: R2, R3, R4, R5, R12, plus new R13. R2 corrects the form id (ACP form mode has no id; host ids require the `frm_` prefix), R3 removes the ACP external field, R4 adds stale-event handling, R5 adds startup orphan cleanup, R12 declines request-scoped requests, and R13 adds human-only resolution. User-facing scope is unchanged.

## Product Contract

### Summary

Route ACP form elicitations through the host's existing `mcp-elicitation` request path with a broker-minted `frm_acp_` form id. The session owns the pending request, any Desktop window that opens the session can render it, and the plugin settles it from host form events. Permission requests keep their native approval card and join the same session lifecycle for cancellation and cleanup.

### Problem Frame

When an ACP agent needs input mid-turn, the plugin creates a form with `metadata.kind` `acp-elicitation`. Desktop's request tree only recognizes `question`, `websearch.provider`, and `mcp-elicitation`, so the form is created but never shown. The user cannot answer, and the agent waits until the 10-minute answer timeout.

The request is also tied to one GUI window. That window claims the request, creates the form, and polls it every 500 ms. Closing or reloading the window cancels the form even when another window could answer. A crash between claim and form creation leaves the request stuck for the full timeout, and a second window cannot take over. The result is lost input, a stalled agent, and a lifecycle that does not match OpenCode's native question or permission surfaces.

### Requirements

**Delivery and rendering**

- R1. ACP form elicitations are created in the OpenCode session of the active turn with `metadata.kind` `mcp-elicitation`, so the session's native request dock treats them as answerable requests.
- R2. The plugin server mints the form id, stores it with the pending request, and sends it to the window. The id starts with `frm_acp_` and is unique to the request. A window creates the form with that id; a duplicate create is adopted as already created.
- R3. The request shows the external ACP agent's name as its title and the ACP message as its detail, so it is not mistaken for an MCP-server request. String, number, integer, boolean, and multiselect fields render through the native dock.
- R4. The plugin server settles the ACP request from the host's `form.replied` and `form.cancelled` events. Events for unknown, already-settled, or mismatched requests are ignored. The subscription reconnects, and a missed terminal event is reconciled from the form's terminal state.
- R5. A pending elicitation follows its turn. It stays answerable while the turn is alive. When the turn is aborted, the OpenCode session is deleted, or the plugin shuts down, the ACP request is cancelled and cancellation of its form is attempted. On plugin startup or window attach, an ACP-marked form with no pending request is cancelled.
- R6. One elicitation is visible per session at a time. The plugin emits only the first pending request for form creation; later requests become visible after the current request resolves. The host's first-pending-form selection is the backstop.
- R7. Request ownership belongs to the session, not a window. Closing, reloading, or switching windows does not cancel the request, and a later window can display the same request. Window teardown only clears local state.

**Permission**

- R8. ACP permission requests keep the native OpenCode approval card and its once/always/reject semantics. They join the session pending-request registry for cancellation and cleanup. Closing the plugin rejects pending permission waiters, and session deletion removes them.

**Validation**

- R9. The plugin validates the ACP schema before creating a form: `type` is `object`, `requestedSchema` and `properties` are present, every required key exists in `properties`, option lists are non-empty, patterns compile, length and item bounds are non-negative integers, and numeric bounds are finite. A request the plugin cannot represent is declined and the reason is logged; it is never accepted with missing fields. A schema with no properties is accepted with empty content.
- R10. The host validates submitted answers, including required fields, option membership, patterns, integers, and unknown keys. The plugin maps the host's accepted answer to ACP content. A value the host accepts but ACP cannot express is declined and logged; it is never returned as `accept`.

**Surface scope**

- R11. Elicitation is session-scoped. v1 adds no global cross-session popup or notification.
- R12. The plugin continues to advertise form mode only. URL-mode elicitations and request-scoped elicitations without a session are declined.

**Human-only resolution**

- R13. The plugin adds no answer or dismiss path of its own. Resolution happens through the host form API from Desktop; the reconciliation RPC accepts only a terminal state read from that form. Any local process with access to the server, including an agent with a shell, can still call the host form API; a true human-only gate requires an upstream authorization change and is not part of this plan.

### Key Decisions

- **Reuse `mcp-elicitation` instead of a custom kind.** Desktop's request tree accepts only three kinds, and reusing one keeps the work inside this repository. (session-settled: user-directed — chosen over adding an `acp-elicitation` kind upstream: avoids an upstream dependency and a minimum-version bump.) Governs R1, R2.
- **The session owns the request; windows are renderers.** The server keeps the pending state and a window only renders it. (session-settled: user-directed — chosen over a window-owned claim and lease: the request must survive reloads and multiple windows.) Governs R2, R4, R7.
- **Follow the turn lifecycle instead of a fixed timeout.** A request stays answerable until its turn ends, matching the native question tool. (session-settled: user-directed — chosen over a 10-minute deadline or a 2-second decline: silent timeouts were the failure being fixed.) Governs R5.
- **Permission keeps its native card.** Only cancellation and cleanup are shared with elicitation. (session-settled: user-directed — chosen over unifying both under one card: approval and input collection have different semantics.) Governs R8.
- **Only a person can resolve an elicitation.** The plugin does not expose an answer path to agents. (session-settled: user-approved — proposed with the trust boundary visible: an agent must not answer its own request.) Governs R13.
- **Strict schema validation, host-owned answer validation.** Incomplete mappings are rejected before a form exists; the host rejects invalid answers before they reach the plugin. Governs R9, R10.
- **Defer URL mode, request-scoped requests, and global surfacing.** None fit the native session dock this plan reuses. Governs R11, R12.

### Key Flows

- F1. Elicitation during a turn
  - **Trigger:** An ACP agent sends a form elicitation.
  - **Steps:** The broker validates the schema, mints `frm_acp_<uuid>`, and registers the pending request under the OpenCode session. It emits the first pending request for that session to Desktop windows on the location. A window creates the form with the supplied id and kind `mcp-elicitation`; a duplicate create is adopted. The native dock shows the request. The user submits or dismisses it, the host emits `form.replied` or `form.cancelled`, and the server maps that event to ACP `accept` or `cancel` and emits the next pending request.
  - **Outcome:** The agent receives the answer or cancellation, with no timer and no window claim.
  - **Covers:** R1, R2, R3, R4, R5, R6, R7, R9, R10, R13.

- F2. Window reload or a second window
  - **Trigger:** A Desktop window attaches while a request is pending.
  - **Steps:** The window reads the session's pending requests and existing forms. It creates only the missing first form, adopts an existing form by id, and cancels ACP-marked forms that no longer have a pending request. Teardown clears local state without cancelling the request.
  - **Outcome:** The request survives window churn, regardless of which window created the form.
  - **Covers:** R2, R4, R5, R7.

- F3. Permission request
  - **Trigger:** An ACP agent sends `session/request_permission`.
  - **Steps:** The request continues through the native approval card. It joins the session pending-request registry and is removed when the reply arrives, the session is deleted, or the plugin closes.
  - **Outcome:** Permission behaviour is unchanged for the user; only cancellation and cleanup are shared.
  - **Covers:** R8, R13.

### Acceptance Examples

- AE1. When Desktop opens a session with a pending elicitation, the native dock shows the ACP agent name, the ACP message, and the fields. **Covers R1, R3.**
- AE2. When the window that created the form closes before the user answers, reopening or using another window still shows the same form, and submitting delivers the answer. **Covers R2, R4, R7.**
- AE3. When the user stops the turn while a request is pending, the agent receives `cancel` and the form is removed. **Covers R5.**
- AE4. When two elicitations arrive in one session, only the first is shown; the second appears after the first resolves. **Covers R6.**
- AE5. When the schema requires a field the host cannot represent, the agent receives `decline` and the reason is logged; it never receives `accept` with missing data. **Covers R9.**
- AE6. When the submitted answer fails host validation, the form stays pending and the agent receives no answer; when the host accepts but ACP cannot express the value, the agent receives `decline`. **Covers R10.**
- AE7. When a URL-mode or session-less request arrives, the plugin declines it because it advertises form mode only and needs a session. **Covers R12.**
- AE8. When an OpenCode agent inspects the plugin's own RPC and tool surface, it finds no answer or dismiss method. The host form API remains reachable to any local process and is the documented trust boundary. **Covers R13.**

### Scope Boundaries

- No upstream OpenCode change and no new request kind.
- No URL or OAuth flow. Sensitive interactions stay outside form elicitation.
- No request-scoped elicitation without an OpenCode session.
- No redesign of the permission card.
- No global cross-session popup or notification for pending elicitations.
- No custom decline button, pre-submit review, or form styling. The native dock provides Submit and Dismiss.
- No arbitrary request timeout.
- No transcript or audit entry for a resolved elicitation; the native form is the only record in v1.

#### Deferred to Follow-Up Work

- A visible queued-request indicator when more than one elicitation waits in a session.
- A decline-reason channel to the ACP agent, since ACP `decline` carries no message.
- Cross-version compatibility between a Desktop GUI bundle and a separately upgraded remote server plugin.
- Upstream session-delete and session-move form cleanup.
- An upstream authorization check that can enforce human-only resolution for local processes.

**Known limitation:** the host does not cancel pending forms when a session is deleted or moved, and a deleted session may no longer accept `form.cancel`. The plugin settles the ACP request and attempts cancellation; a residual form can remain in the Form cache until the location closes. The native form also disappears from view after it resolves, so v1 does not provide a transcript.

### Dependencies / Assumptions

- OpenCode Desktop 2.4.x recognizes `mcp-elicitation` forms, accepts a caller-supplied `frm_`-prefixed form id, and returns a duplicate-create conflict. Verified against upstream `v2.4.2`.
- Server plugins receive `form.replied` and `form.cancelled` for forms they did not create. Verified against upstream `v2.4.2`.
- Pending forms have an infinite TTL and are not cleaned up on session deletion. The window-side reconciler and startup sweep handle the connected-window cases; the residual case is the known limitation above.
- The native dock exposes only Submit and Dismiss. Dismiss is a withdrawal, so it maps to ACP `cancel`; explicit `decline` is produced only when the plugin cannot represent the request. The agent cannot distinguish an explicit refusal from a close, and that limitation is accepted.
- The host answer builder omits empty strings and arrays, coerces numbers, and always includes optional booleans as `false`. The plugin maps those values as submitted.
- A settled form remains readable through `form.get` for 10 minutes; the attach-time reconciliation uses that window. After it expires, a missed terminal event cannot be reconciled.
- Server plugins receive `session.deleted`; if the event is not delivered, the next attach sweep still cancels orphan forms.
- The host dock names the rejected field and reason when an answer fails validation. If it does not, Submit looks like a no-op; U4 checks the visible feedback.
- Local processes with server access, including the ACP agent subprocess or an OpenCode agent with a shell, can call the host form reply API. The plugin adds no separate authorization gate; true human-only enforcement is deferred.
- Desktop GUI and remote server plugin versions are upgraded together. Cross-version compatibility is deferred.

### Open Questions

- Deferred to Planning — Unrepresentable-schema visibility: should the Desktop window show a toast when a request is declined before a form exists, or is the server log enough? The current plan logs the reason.

### Sources / Research

- `packages/opencode-acp/src/interaction/elicitation.ts` — current broker, claim window, answer timeout, schema mapping.
- `packages/opencode-acp/src/gui/elicitation.ts` — current Desktop bridge, `acp-elicitation` kind, 500 ms polling.
- `packages/opencode-acp/src/interaction/permission.ts` — native permission card, waiter lifecycle, nonce correlation.
- `packages/opencode-acp/src/rpc.ts` — current elicitation RPC and event schemas.
- `packages/opencode-acp/src/agents.ts` — turn routing and form-only capability advertisement.
- Upstream `anomalyco/opencode` `v2.4.2`: `packages/app/src/session/requests/session-request-tree.ts`, `model.ts`, `session-elicitation-dock.tsx`, `packages/core/src/form.ts`, `packages/core/src/mcp/index.ts`, `packages/core/src/plugin/host.ts`.
- `@opencode/schema` `v2.4.2` — `Form.ID` prefix, field and answer schemas.
- `scripts/desktop-test.mjs` — isolated Desktop harness used for manual verification.
- ACP elicitation specification: <https://agentclientprotocol.com/protocol/v1/elicitation>.

## Planning Contract

### Key Technical Decisions

- KTD1. **Mint the form id on the server.** ACP form elicitation carries no id, and `HostContext` does not expose the JSON-RPC id. The broker mints `frm_acp_<uuid>` before emitting the request, stores it on the pending entry, and sends it in the view. The `frm_` prefix satisfies the host `Form.ID` schema. Governs R2.
- KTD2. **Keep pending requests in a server-side session registry.** The registry owns request state, form id, agent, session, and schema. Windows read views and create forms; they do not own the request. ACP-marked forms are identified by metadata written at creation. (session-settled: user-directed — chosen over a window-owned claim: the request must survive reloads and multiple windows.) Governs R2, R4, R7.
- KTD3. **Settle from the host form bus with reconnect and one-time reconciliation.** One subscription per plugin location listens to `form.replied` and `form.cancelled`, filters by the pending form id, and ignores unknown or settled ids. A subscription error restarts the loop. The GUI reports the terminal state it observes on its own form subscription through a narrow settle RPC, and repeats that read once on window attach. That RPC is a reconciliation path, not an authorization boundary. Governs R4, R5, R13.
- KTD4. **Emit the head request only.** The server keeps pending requests in arrival order per session and emits only the first for form creation. After it settles, the server emits the next. This preserves request order and keeps one dock entry visible. The host's first-pending selection remains a backstop. Governs R6.
- KTD5. **Let the host validate answers.** `Form.reply` already rejects unknown keys, missing required fields, invalid options, patterns, and integer values before it emits `form.replied`. The plugin validates the schema before create and only maps the host's accepted answer; it does not duplicate the host's answer validation. Governs R9, R10.
- KTD6. **Share one session lifecycle with permission.** A small session request registry cancels elicitation and permission waiters on `session.deleted` and plugin close. `PermissionBroker.close()` rejects pending waiters instead of only stopping its event stream. The permission card itself is unchanged. (session-settled: user-directed — chosen over a unified card: approval and input collection have different semantics.) Governs R5, R8, R13.
- KTD7. **Make cancellation stateless.** `elicitationCancelled` carries `requestID`, `sessionID`, and `formID`; any window can call `session.form.cancel` without having created the form. Bridge teardown only clears local state and never cancels a request. A startup or attach sweep cancels ACP-marked forms with no pending request. Governs R5, R7.
- KTD8. **Use the official client form types and host data events.** The GUI imports the form API types from `@opencode/client` (type-only) instead of the local `FormApi` cast. It reads pending forms from `server.data.session.form.list` and reacts to `form.created`, `form.replied`, and `form.cancelled`; it does not poll `form.get` every 500 ms. Governs R2, R3, R7.

### High-Level Technical Design

```mermaid
sequenceDiagram
  participant Agent as ACP agent
  participant Broker as ElicitationBroker
  participant Bus as Host form bus
  participant GUI as Desktop bridge
  participant Dock as Native dock

  Agent->>Broker: elicitation/create (form)
  Broker->>Broker: validate schema, mint frm_acp id, register pending
  Broker-->>GUI: elicitation view (requestID, formID, sessionID, fields)
  GUI->>Bus: session.form.create(id, kind=mcp-elicitation)
  Bus-->>Dock: form.created
  Dock-->>Bus: form.replied / form.cancelled
  Bus-->>Broker: form.replied / form.cancelled
  Broker-->>Agent: accept / cancel
  Broker-->>GUI: next head request, if any
```

```mermaid
stateDiagram-v2
  [*] --> Validating
  Validating --> Declined: schema cannot be represented
  Validating --> Queued: valid
  Queued --> AwaitingForm: head emitted
  AwaitingForm --> AwaitingForm: duplicate create adopted
  AwaitingForm --> AwaitingForm: window leaves before create; later window creates
  AwaitingForm --> Answered: form.replied
  AwaitingForm --> Cancelled: form.cancelled
  AwaitingForm --> Cancelled: turn abort / session delete / plugin close
  Answered --> Declined: ACP mapping fails
  Answered --> [*]: accept
  Cancelled --> [*]: cancel
  Declined --> [*]: decline
  Answered --> Orphan: form still exists after settlement
  Cancelled --> Orphan: form still exists after settlement
  Orphan --> [*]: startup or attach sweep
```

### Assumptions

- A duplicate `session.form.create` returns a generic conflict; the GUI treats a later successful list/get for the same id as success. The client has no typed already-exists error.
- `form.replied` and `form.cancelled` do not carry form metadata; the form id is the only correlation key. The broker knows the id before creation.
- ACP property types are `string`, `number`, `integer`, `boolean`, and array of primitives. Other property types are unrepresentable and cause a decline when required.
- Unknown string formats are rejected rather than silently rendered as free text.
- A schema with zero properties is accepted with empty content; it is not treated as a consent prompt.
- The host can display only one pending form per session. The server's head-only emission makes the visible order deterministic.
- The host does not retain a resolved form in the session transcript; audit visibility is deferred.

### Risks & Dependencies

- **Upstream kind coupling.** `mcp-elicitation` is an MCP-owned kind. A future host change could narrow its use; the plan pins the verified 2.4.x behavior and records the semantic debt.
- **Event loss.** A missed `form.replied` can leave a turn waiting. The plan adds a reconnecting subscription and a one-time terminal-state reconciliation; it does not poll.
- **Orphan forms.** Pending forms have infinite TTL and session deletion does not clean them. The sweep covers connected windows; a residual form can survive until the location closes.
- **Duplicate creation races.** Multiple windows receive the same event. Deterministic ids and 409 adoption keep exactly one form.
- **No window attached.** The request waits until a window opens or the turn is stopped. This is the accepted attended-only trade-off; no fallback timeout is added.
- **No automated tests.** The repository has no test runner and `AGENTS.md` says not to add unit tests unless asked. Verification uses a local ACP stub and the Desktop harness.
- **Local-process trust.** Any process with access to the server, including the ACP agent subprocess or an OpenCode agent with a shell, can call the host form reply API. The plugin adds no separate authorization gate; a true human-only gate requires an upstream change.
- **Malicious form secrets.** An ACP agent that ignores the specification can ask for credentials in a form. The plugin cannot detect it, and the submitted value is delivered as ACP content; URL mode is not advertised, but form mode is not a confidentiality boundary.
- **Version mismatch.** A Desktop GUI and a remote server plugin can be upgraded separately. The plan assumes matching versions; cross-version compatibility is deferred.

## Implementation Units

### U1. Shared session request lifecycle

- **Goal:** Give elicitation and permission one server-side place to register pending work, cancel it on turn abort, session deletion, and plugin close, and keep permission waiters from surviving a teardown.
- **Requirements:** R5, R8, R13.
- **Dependencies:** None.
- **Files:** `packages/opencode-acp/src/interaction/requests.ts` (new), `packages/opencode-acp/src/index.ts`, `packages/opencode-acp/src/interaction/permission.ts`.
- **Approach:** Add a registry keyed by OpenCode session. Each entry holds pending request handles, the active turn's abort signal, and a cancel callback. When the turn signal fires, cancel that entry's ACP request and remove it. Subscribe to `session.deleted` in `setup` and cancel the matching entries. On plugin close, cancel every entry and reject pending permission waiters. Keep the permission card and its reply path unchanged. Do not add an agent-callable resolution method.
- **Patterns to follow:** `PermissionBroker`'s long-lived event subscription and `close()` hook; `SessionService.watchTitles`' abortable event loop.
- **Test scenarios:**
  - Delete a session with one pending elicitation and one pending permission; both are removed and the permission waiter is rejected. If `session.deleted` is not delivered, the next attach sweep still clears the form.
  - Abort a turn with a pending elicitation; the request is settled and removed from the registry.
  - Close the plugin with a pending permission card; the waiter rejects and no second reply is attempted.
  - Settle a request twice; the second settlement is ignored.
- **Test files:** None — the repository has no test runner and `AGENTS.md` forbids adding unit tests unless asked. These scenarios run through U4's stub and the Desktop harness.
- **Verification:** `pnpm --filter @saltfishpr/opencode-acp typecheck` passes; the manual scenarios show no leaked waiters and no double settlement.

### U2. Server elicitation broker and host-event settlement

- **Goal:** Replace the claim/answer/polling broker with a session-owned pending pipeline that mints the form id, validates the schema, emits only the head request, and settles from host form events.
- **Requirements:** R1, R2, R4, R5, R6, R9, R10, R12, R13.
- **Dependencies:** U1.
- **Files:** `packages/opencode-acp/src/interaction/elicitation.ts`, `packages/opencode-acp/src/agents.ts`, `packages/opencode-acp/src/index.ts`, `packages/opencode-acp/src/rpc.ts`.
- **Approach:** Mint `frm_acp_<uuid>` per request and store it with the pending entry. Validate the ACP schema in the existing mapping step: `toFormFields` returns either the fields or the first unrepresentable key with a reason; the broker declines on an error instead of dropping the field. Register the request in U1's registry. Emit the first pending view for the session, including `requestID`, `formID`, `sessionID`, `directory`, `agentName`, `message`, `fields`, and `toolCallID`. Subscribe once per location to `form.replied` and `form.cancelled`; resolve by form id, ignore stale ids, and emit the next head request after settlement. Extend `elicitationCancelled` to carry `requestID`, `sessionID`, and `formID`. Replace `claimElicitation`, `answerElicitation`, and `elicitationForm` with a session-scoped `pendingElicitations` query and a narrow GUI-only failure/reconciliation method. Decline URL mode and session-less requests. Keep the empty-properties acceptance path.
- **Patterns to follow:** `PermissionBroker`'s abortable `ctx.event.subscribe` loop; pure mapping helpers in the current `interaction/elicitation.ts`.
- **Test scenarios:**
  - Covers AE1. A valid single-field request creates one pending entry, emits one view, and accepts the submitted answer.
  - Covers AE4. A second request in the same session does not emit a form until the first settles; then the second is emitted.
  - Covers AE5. A schema with an unsupported required field is declined and logged.
  - A schema with an invalid regex, a negative length bound, or an unknown format is declined before create.
  - A URL-mode request and a request-scoped request without a session are declined.
  - A `form.replied` for an unknown or already-settled id is ignored.
  - A form event whose id belongs to a different session is ignored.
  - A form event arrives after turn abort; the request is already settled and the event is ignored.
- **Test files:** None — see U1.
- **Verification:** Typecheck passes; the stub exercises each scenario and the agent receives exactly one terminal response per request.

### U3. Desktop form renderer and reconciler

- **Goal:** Create the native `mcp-elicitation` form with the server's id, adopt duplicates, reconcile missing and orphaned forms, and stop owning the request lifecycle.
- **Requirements:** R1, R2, R3, R4, R7, R11, R13.
- **Dependencies:** U1, U2.
- **Files:** `packages/opencode-acp/src/gui/elicitation.ts`, `packages/opencode-acp/src/gui/definition.ts`, `packages/opencode-acp/src/rpc.ts`, `packages/opencode-acp/src/gui/index.tsx`, `packages/opencode-acp/package.json`.
- **Approach:** Use the official `@opencode/client` form types instead of the local `FormApi` cast, and add `@opencode/client` to the package devDependencies for the type-only import. On an `elicitation` view, create a form with the supplied `formID`, kind `mcp-elicitation`, title from the agent name, and metadata `{ kind: "mcp-elicitation", message, acp: { requestID, sessionID, agentName } }`, taking `message` and `agentName` from the view. Classify create failures: a conflict means adopt the existing form by id; an invalid form means report failure and let the broker decline; a missing session means report cancellation; a transport failure retries because the id is fixed. Subscribe to `form.created`, `form.replied`, and `form.cancelled`; after a terminal event, report the observed terminal state through the settle RPC if the broker has not already settled it, then ask the broker for the next head request. On attach, server reconnect, session open, or session switch, reconcile: create the missing head form and cancel ACP-marked forms with no pending request. Filter every scan by `server.id` and session. Teardown only clears local state.
- **Patterns to follow:** `src/gui/hydrator.ts`'s in-flight set and keyed effects; `src/gui/shared/location.ts`'s location waiting; `retryUnavailable` for read-only calls only.
- **Test scenarios:**
  - Covers AE1. A pending view creates one form with the supplied `frm_acp_` id, the agent name as title, and `message` in metadata so the dock renders the ACP detail.
  - Covers AE2. Two windows create the same form; one succeeds, the other adopts the existing form, and the answer settles once.
  - Covers AE2. The creating window closes before the user answers; a second window opens the session and shows the same form.
  - A window reload triggers a sweep that cancels an ACP-marked form with no pending request.
  - A transport failure during create retries with the same id and does not decline the request.
  - A 400 invalid-form response reports failure and the broker declines the request; a 404 session response reports cancellation.
  - Bridge teardown does not cancel or settle a live request.
  - Covers AE8. An OpenCode agent with its tools cannot answer or dismiss the form; only the dock's submit or dismiss path resolves it.
  - A scan for server A never queries a directory from server B.
- **Test files:** None — see U1.
- **Verification:** Typecheck and build pass; the Desktop harness shows the form in the dock, adopt-on-conflict, and recovery after reload.

### U4. Verification harness and documentation

- **Goal:** Make the new flow reproducible without a real Antigravity account, and document the behavior and its known limits.
- **Requirements:** All; primarily R1, R4, R5, R6, R9, R12, R13.
- **Dependencies:** U2, U3.
- **Files:** `packages/opencode-acp/scripts/acp-elicitation-stub.mjs` (new), `packages/opencode-acp/DEVELOPMENT.md`, `packages/opencode-acp/README.md`.
- **Approach:** Add a stdio ACP stub that implements `initialize`, `session/new`, and `session/prompt`, then emits scenario-controlled `elicitation/create` requests: single field, multi-field, two concurrent requests, unsupported required field, invalid schema, URL mode, delayed answer, and cancellation. Use the existing `scripts/desktop-test.mjs --plugins opencode-acp --watch` harness with an isolated profile. Document the smoke checklist, the attended-only behavior, the single-form-per-session rule, and the session-deletion limitation in README/DEVELOPMENT.
- **Patterns to follow:** `scripts/desktop-test.mjs` launch and log options; `packages/opencode-acp/DEVELOPMENT.md`'s local debugging sections.
- **Test scenarios:**
  - The stub's happy-path request appears in the dock and its answer reaches the stub.
  - A second request is hidden until the first resolves.
  - Closing and reopening the window keeps the request answerable.
  - Stopping the turn cancels the request and removes the form.
  - A schema the plugin cannot represent is declined and logged.
  - A malformed answer is rejected by the host, the dock names the rejected field and reason, and the form stays pending.
  - A plugin reload leaves no answerable ACP form after the sweep; a submit attempted before the sweep is not delivered to an agent.
- **Test files:** None — the stub is a development harness, not an automated test suite.
- **Verification:** The stub runs against the isolated Desktop, every scenario is observable in the dock or the stub log, and the README/DEVELOPMENT instructions match the observed behavior.

## Verification Contract

| Gate       | Command                                            | Applies to |
| ---------- | -------------------------------------------------- | ---------- |
| TypeScript | `pnpm --filter @saltfishpr/opencode-acp typecheck` | U1-U4      |
| GUI bundle | `pnpm --filter @saltfishpr/opencode-acp build`     | U2-U4      |
| Formatting | `pnpm format:check`                                | U1-U4      |

Manual verification uses the existing isolated Desktop harness:

```bash
node scripts/desktop-test.mjs --plugins opencode-acp --watch
```

Run the stub from `packages/opencode-acp/scripts/acp-elicitation-stub.mjs`, open the ACP session, and confirm the scenarios in U4. Repeat with two Desktop windows, then with the plugin reloaded. The repository has no automated test runner and `AGENTS.md` says not to add unit tests unless asked; adding a runner is a separate change.

## Definition of Done

- R1-R13 are implemented and traceable to U1-U4.
- No `acp-elicitation` kind, claim protocol, answer RPC, or 500 ms form polling remains.
- The server mints `frm_acp_` ids, emits one head request per session, and settles from host form events with stale-id guards.
- A second window can answer a request created by another window, and closing the creating window does not cancel it.
- Turn abort, plugin close, and the startup/attach sweep cancel or clear pending requests and ACP-marked orphan forms.
- Permission cards keep their native behavior; pending waiters are rejected on plugin close and session delete.
- The native dock shows the ACP agent name, the ACP message, and the supported fields.
- Typecheck, build, and format checks pass; the U4 stub scenarios are observed in the isolated Desktop.
- README and DEVELOPMENT describe the native dock path, the attended-only behavior, the single-form-per-session rule, and the session-deletion limitation.
- No abandoned experiment code remains in the diff.

## Deferred / Open Questions

Entries here are review items left for the author; they do not block implementation.

### From 2026-12-02 review

- **Declined requests leave no visible trace** — R9, schema validation before form creation (P2, design-lens, confidence 75)

  A request the plugin cannot represent is declined while the person never sees it; the reason exists only in the server log, so the agent's refusal report reaches the user without context. Change: emit a decline event with the agent name, session, and reason, and show it as a Desktop toast; add a stub scenario for an unsupported required field.
