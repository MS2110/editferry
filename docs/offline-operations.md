# Offline operation contract

Adopt offline replay one operation at a time. An operation is eligible when the user can understand the eventual effect, the server can recheck authorization and apply it against current data, and retries can recover the same outcome. The app owns the rules, local retention and server handler.

| What the user needs | How the app handles it offline |
| --- | --- |
| A previously downloaded task title | Show the permitted projection while the device's offline access window is open. Mark it as cached wherever the user needs to distinguish it from a current answer. |
| Current access, availability, pricing, or another time-sensitive answer | Require a live response. A cached answer cannot authorize a server action or renew an access window. |
| A task rename that can safely wait | Save the proposal and queue entry together. Replay after revalidating the original account and workspace. Compare against the title revision the user saw. |
| An action whose meaning changes with time or circumstances | Save a draft if policy allows. Present current terms online and ask for confirmation before submitting. |
| An action that may run unattended only before a deadline | Replay only within the declared deadline. The server enforces the deadline for first execution and can resolve a receipt for work already accepted. Show an expired action and let the user review and submit again where allowed. |

Keep irrevocable or externally visible actions online unless the app can establish those guarantees for their full delivery path. If a database write triggers external work, the transaction must persist the intention to deliver it, and the delivery path must separately handle uncertain outcomes and retries.

## What goes into a queue entry

- **Operation kind and schema version.** Identify the handler and how it interprets the payload. The pilot's `renames` queue uses the original version 1 format. Its Edge adapter sends `version: 1`.
- **Stable operation ID.** Generate a UUID for each new intent and persist it with the payload in the same local transaction. Use that ID and exact semantic payload on every retry, including after a crash or a lost response. Changing the proposed edit or confirming an expired action starts a new operation.
- **Scope.** Bind the entry to the Supabase project, authenticated actor, workspace and record. Open a separate local scope for a different account. A fresh session for the original actor can deliver the entry. On every delivery the server derives or verifies the actor from the current credential and checks current workspace, record and field permissions.
- **Base revision.** Record the last revision the user actually edited against. Compare it to the authoritative revision inside the write transaction. Every writer of the affected fields must advance that revision.
- **Deadline or confirmation rule.** Declare whether the intent has a deadline or can wait until the user signs back in. When a deadline is required, use a server-enforceable expiry attached to the original intent. Keep the deadline fixed across retries and use the device clock only for early UI feedback.

The server serializes concurrent calls sharing an actor and operation ID. It binds that ID to the payload, including workspace, record, base revision and effect. It commits the receipt with the existing business write in one transaction. Duplicate delivery returns the recorded outcome if current read access permits it. A different payload under the same ID is rejected. For the task pilot, loss of write permission rejects new writes. A replay of an already accepted write can still recover its receipt while read access remains. Loss of read access prevents both execution and receipt disclosure.

## Retention and compatibility

Declare how long the device can display cached records, how long it may hold pending payloads, and when the server stops accepting first delivery. These are separate decisions. Keep receipts available for at least the longest time an entry can still be submitted and reconciled. A bounded receipt retention policy must also prevent late first execution when the receipt that once guarded the ID has expired, for example by retaining a deduplication marker or enforcing the original deadline. An uncertain delivery after the deadline needs receipt or authoritative state reconciliation before the app can tell the user whether it applied.

The task pilot allows local display and editing for 15 minutes after online verification, capped by the session token expiry. After that, the screen locks. The original account's pending rename stays on disk and may resume once access is verified again. The pilot has no independent rename deadline or automatic receipt pruning. Confirmed read revocation purges the local task and pending edit. This retention policy is for the fictional pilot and needs an explicit app decision before reuse.

Keep a handler for old queue versions through their supported lifetime or migrate entries transactionally when the old intent, scope, revision and receipt identity can all be preserved. Otherwise stop automated delivery of the incompatible entry, keep its proposal only while local access permits, and surface **Needs attention** so the user can discard it or deliberately submit a fresh edit. Skip or complete the incompatible entry so it cannot block later work. Retain the old ID for receipt reconciliation if earlier delivery was uncertain. If the device loses access, hide and purge the payload under the app's retention policy.

The pilot's Edge Function rejects an unsupported request version without applying it. The version 1 device queue uses a fixed schema and has no general migration mechanism. An adopting app must implement handling for older local queue formats before changing that schema.

## Outcomes and retry behavior

| Server or transport result | Queue and user outcome |
| --- | --- |
| Durable local save | Show **Saved on this device** after the local transaction commits. |
| Temporary network failure, timeout, auth service failure, or lost response | Keep pending and retry with backoff and the same ID. A missing or expired credential needs a valid session for the original account before replay. |
| `synced` and accepted revision | Acknowledge the queue entry. Show **Synced** when the authoritative download reaches the accepted revision. |
| `conflict` and current revision | Finish automated delivery and show **Needs attention**. Show the proposal and current title to the authorized user. |
| `rejected` | Finish automated delivery and show **Needs attention**. An invalid intent, permission rejection with read access, or incompatible version requires user action. |
| `denied` | Stop replay and purge the scope according to policy. Use a notice without record content. |

## Pilot adapter

For functions that follow the pilot contract, pass `operations: createTaskRpcOperations()` to `TaskSession`. Import the helper from `editferry`. Both calls use the app's Supabase client and send `p_actor`, `p_workspace` and `p_task`. Rename also sends `p_operation` (the same ID on every retry), `p_base` (the revision the user edited) and `p_title`.

The read function returns true or false. A 403 from that function means read access was removed and the device should clear this scope. If your gateway can also return 403 for a temporary outage, use your own access callback so only confirmed loss of read access clears the data. A 403 from the rename function triggers a fresh read check. An unreachable service leaves the edit queued. A successful rename call returns one of the outcomes in the table above.

For functions with a different signature, provide the following callbacks. Keep the app's checks and receipt transaction in its server operation. [Example adapter](../examples/shared/workflow.js) · [Download rules](../powersync/sync-config.yaml)

```js
const operations = {
  access(client, scope) {
    // Resolve a boolean only after checking current read access with the server.
    return checkTaskAccess(client, scope)
  },
  rename(client, scope, operationId, { base, title }) {
    // Reuse the app's write handler with receipt and revision checks in its transaction.
    return applyAuthorizedRename(client, scope, operationId, { base, title })
  },
}
```

In the pilot, both adapters use `editferry_task_access` for the live read check. The RPC adapter calls `editferry_rename_task` directly. The Edge adapter calls `editferry-rename-task`, which authenticates the bearer token against Supabase Auth and uses that token for the same rename RPC. The RPC locks the current grant and records the receipt with its update. The two transports can replay the same queued operation without creating a second write. [Pilot SQL](../supabase/migrations/20261210095940_task_title_pilot.sql) · [Edge Function](../supabase/functions/editferry-rename-task/index.ts)
