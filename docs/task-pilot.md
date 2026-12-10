# Task title pilot proposal

**Decision for the fictional pilot:** a signed-in user may reopen one assigned task's title on a previously verified device for up to 15 minutes. A successful online check renews the window. It ends sooner if the Supabase session token expires. Squario still needs to approve eligible users, fields, devices and duration.

The [offline operation contract](offline-operations.md) describes how to apply the pilot's replay rules to other app operations.

| Question | Pilot decision |
| --- | --- |
| What crosses the wire? | The download stream selects task ID, title and title revision. The grant joins the authenticated user to the task. The requested workspace and task further narrow the selection. Private notes and other fields have no download path. |
| What stays locally? | PowerSync SQLite holds that projection, verification timestamps, and one proposed title with its operation ID, base revision and outcome. Each Supabase project, user, workspace and task has a separate database. |
| What counts as saved? | One SQLite transaction commits both the proposed title and an immutable upload-queue entry. Only then can the screen show **Saved on this device**. The first pilot allows one outstanding rename per task. |
| Who decides the result? | The app supplies its Supabase client and two operations, one to verify read access and one to apply a rename. The example rename RPC checks the authenticated actor, assignment, field permission and base revision. It records the operation receipt and the mutation in the same PostgreSQL transaction. |
| What happens after a lost response? | Network failures leave the engine transaction pending. Replaying the same actor, operation ID and payload returns the recorded outcome. Reusing the ID with a different payload is rejected. |
| What does a collision look like? | The first authorized update against the observed revision wins. The second device displays **Needs attention**, the proposed title and the current server title. The user can keep the server title or edit and submit again against the new revision. Write rejection also preserves the proposed title while the user retains read access. |
| What happens at expiry? | The screen locks. The local queue remains on disk until the original account can revalidate. Loss of read access discards the scope's records and pending upload, and displays a content-free notice. A different signed-in user opens a different database. |
| What can a disconnected device know? | It knows the last verified grant. Reconnect and returning to the foreground trigger another check. Active clients also check periodically. The device clock, OS account, sandbox and browser profile are trusted for this pilot. |

## Squario adoption decision

Squario's mobile access gate currently verifies session, workspace and entitlements online. An offline grant would change who can reopen business records. Confirm the retention and device policy, including whether the database and pending edits need encryption, physical deletion at expiry, backup exclusion, and shared-device support. The pilot locks expired data at the application layer.

The Squario adapter should project only assigned, permitted task titles. It must translate its own membership, entitlement and field-mask checks into the download filter. For writes, its task feature dispatches a title patch through `write_resource_upsert` with `p_resource = 'project_tasks'`. An app-owned RPC should compare the title revision, invoke that authorized operation, and persist the idempotency receipt in one transaction. Other title writers must advance the same revision. A separate client-side receipt check would leave a crash window between the write and the receipt.

## Engine and adoption criteria

PowerSync is the prototype engine. Its SQLite transaction and upload queue carry the edit across a process restart. The operator must also provision a replication login and publication, a PowerSync service, bucket storage, JWT verification and the download policy. Keep the final engine choice open until a native cold start passes and a second developer can reproduce the workflow and report deployment effort. If the service is the barrier, run the same contract against RxDB with a custom write path for the app's authorized operation. [PowerSync and Supabase](https://supabase.com/partners/catalog/powersync) · [Download rules and RLS](https://docs.powersync.com/integrations/supabase/rls-and-sync-streams.md) · [RxDB replication](https://rxdb.info/replication-supabase.html)

The second developer should record time to first offline save, client integration lines, SQL and service configuration changes, permission knowledge needed and which failure scenarios passed. Packaged desktop needs a separate installed-app test with the network disabled before launch.
