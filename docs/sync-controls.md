# Roll out offline editing and pause uploads

The app owner chooses which installations or accounts can edit offline. Start with a small cohort. Give the release operator permission to change that cohort's flag in the app's configuration service. Support staff can inspect sync details and help users retry. The example task screen has no operator privileges.

## Connect the app's flag

Pass a `SyncRollout` to each `TaskSession` in the same cohort. Existing apps that omit `rollout` keep their current behavior. A control with no cached setting starts paused. Use a new control when switching to a different cohort.

```js
import { SyncRollout, TaskSession } from 'editferry'

// These functions belong to the app's flag service.
const rollout = new SyncRollout({
  cached: flags.lastKnown(cohort),
  readPolicy: () => flags.fetchLatest(cohort),
})
const task = new TaskSession({ ...options, rollout })
const unsubscribe = flags.onChange(cohort, (policy) => rollout.update(policy))
await task.refresh()
```

Return `{ enabled: true, revision: 1 }` to enroll a cohort. Use an app-wide positive integer revision. Increase it for every flag or cohort assignment change, including rollback. Use the same revision on every device that receives that setting. Have the flag service persist the latest setting per cohort before delivering it to the app. It must ignore older responses when updating its cache. On startup supply the latest cached setting, or omit it and wait for an online check. Make `fetchLatest` contact the authoritative service and throw if it is unreachable. Unsubscribe when leaving the cohort.

The shared pilot screen also accepts a `rollout` prop. It hides the editor during a pause, keeps the pending state visible while access is valid, and offers **Check again**. In a separate app use `(await task.snapshot()).editing` to drive the same UI.

## Pause, resume and roll back

1. To pause, the release operator publishes `enabled: false` at a new revision. Clients stop accepting new offline edits once they learn the setting. The existing read lease still controls who can see the task. Leave the local database in place.
2. A disconnected device can still save under its last known setting and valid lease. Every upload checks the current flag online before sending. If the check fails or reports a pause, the edit stays queued. A rename already sent can commit during a pause. Its next delivery uses the original operation ID to recover the receipt.
3. To resume, the release operator publishes `enabled: true` at a higher revision. Refresh on foreground, reconnect or **Check again**. New saves need a successful access check for this revision. Uploads also check access before sending. Confirmed loss of read access purges the task and queue under the pilot's existing retention rule. A network error keeps the queue.
4. To roll back the feature, pause the cohort first and serve the app's online workflow. Keep the queue, database name, access checks and receipt handler compatible. When the fix is ready, resume a small cohort and confirm its pending edits reach a terminal outcome before removing old code. A release that removes the rollout option returns to the legacy upload behavior.

## Diagnose an edit

In the pilot, open **Show sync details**. An app can call `await task.syncStatus()` for the same support data. The operation ID is a random ID generated for the edit. The SDK sends no telemetry. If the app collects diagnostics, use only these status fields. Keep snapshots, RPC arguments, access tokens, account details and raw error text out of logs.

| Observation | Recovery |
| --- | --- |
| Paused or waiting for an access check | Keep the pending edit on this device. Check again online after the operator resumes the cohort. |
| Pending | Check the pending time and upload attempt count. Restore connectivity and keep the original account and workspace open. PowerSync retries automatically. A queue created by an older build can have an unknown pending time. |
| Rollout or access check failed | Check connectivity to the flag or access service. Use **Check again**. A failed check can happen before the first upload attempt. |
| Upload failed or response was lost | Restore the write service. Let the original operation retry. Its ID stays the same and a successful replay returns the original receipt. |
| Conflict | Wait for the current server title. Choose **Use server title** or save a revised proposal. |
| Rejected | Check write permission and title requirements. Discard the proposal or submit a permitted edit. |
| Locked or denied | Reconnect with the original account to check access. A confirmed denial removes the stored edit. Support status withholds operation details once access locks. |
| Synced | The last successful upload time records when this device received an accepted rename. A delayed download can still be catching up. |

Times are device clock milliseconds since the Unix epoch. Upload attempts count dispatch attempts for the current edit, including retries. The last successful upload time survives a new edit and restart. The failure category describes the current session. Discarding a rejected or conflicting proposal clears its local operation details.

To trace a test edit, take the operation ID from sync details. The pilot sends it as `p_operation` to `editferry_rename_task`. A database operator with receipt access can bind that ID as the only parameter to this query. The server indexes receipts by actor and operation. Keep the returned projection narrow.

```sql
select operation, result->>'status' as status
from editferry_private.rename_receipts
where operation = $1;
```

The live test matches a pending device's ID to its receipt after a dropped acknowledgement. The pilot ends at the receipt. An adopter that starts a downstream job should carry the same operation ID into its job metadata so support can follow it there.
