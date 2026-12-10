# Task reminders and delivery

This fictional task extension uses the pilot's existing title revision, assignment and offline rename adapter. Apply the reminder migration after the pilot migration. Configure a fictional provider account for each workspace and at most one reminder schedule for each task. A schedule can supply a replacement title for the scheduled writer. The trigger advances the title revision once when any writer changes the title, including the pilot rename RPC. A private-note or delivery update preserves the title revision.

## Deadline and offline completion

The deadline is the schedule's `due_at`. A device can retain a completion request with a stable operation ID and show **Device pending** until it receives a server decision. On reconnect, call `editferry_complete_task` with the original operation ID, actor, workspace and task. The prototype uses the existing task write grant to authorize completion. A lost response can be retried with the same operation ID, and the original decision is returned while the actor still has read access.

The server stamps `decidedAt` after locking the task. Before the deadline, completion suppresses the reminder. At or after the deadline, completion is still accepted with `late: true`, and the schedule remains eligible for one reminder even if the scheduler runs late. An already accepted reminder remains in the outbox. Completion accepts a separate confirmation delivery in the same transaction. The completion request never invokes the scheduled writer.

Call `editferry_task_delivery_status` after reconnect for the authorized task. It returns the effect kind, server acceptance time and status. A task without a read grant yields no rows. The title projection carries no delivery or provider data.

| Status | Meaning |
| --- | --- |
| Device pending | The device still holds a completion awaiting a server decision. |
| Server accepted | PostgreSQL has committed the operation and outbox row. A submitted effect can remain here until the provider reports a final outcome. |
| Ambiguous | A worker claimed the job and submission is still unconfirmed. |
| Delivered | The provider reported delivery. |
| Failed | The provider reported a terminal failure. A later provider correction with a higher sequence supersedes it. |

## Worker and webhook

Start the server worker with `await startReminderWorker({ db, provider })` from [reminder-delivery.js](reminder-delivery.js), then call `deliverNext()` serially on a worker tick. The database connection stays on the server. The worker commits its claim before it calls the provider. It uses the outbox ID as the provider idempotency key and confirms absence through a provider lookup before submitting with that key. An inconclusive lookup leaves the outcome ambiguous and eligible after the lease. Production providers need equivalent idempotency and authoritative lookup semantics.

Startup reconciles previously submitted and ambiguous effects through provider lookup. It applies the latest reported event using the same deduplication and sequence checks as incoming webhooks. The prototype scans its small delivery ledger on startup.

The webhook handler accepts a POST with an `x-editferry-signature` header containing the hex HMAC-SHA256 of the raw request body. The signed event carries `id`, `account`, `key`, `sequence` and `status`. Only the provider account associated with that outbox job can apply an event. A valid duplicate, delayed event or unknown account/job receives HTTP 204. A bad signature receives HTTP 401. Keep signature verification and the delivery/event transaction on the server.

For a Square Control integration, an administrator can forward the provider webhook in **Development → Webhooks** to `/__square/supabase/functions/v1/editferry-reminder-webhook`. The [reminder Edge Function](../../supabase/functions/editferry-reminder-webhook/index.ts) serves this route. Set `EDITFERRY_REMINDER_SIGNING_SECRET` in the function's server-side secrets and set `verify_jwt = false` for this function in your Supabase configuration. The provider signs the request with its own secret. The function checks the signature before it calls the database with its server key. A temporary database failure returns 503 so the provider can try again. Square answers the provider challenge and broadcasts the unchanged request to running previews. Keep account mappings local to each preview and run catch-up when its worker starts.

## Verify locally

- [The live harness](../../tests/live/run.js) exercises the real browser offline queue, authenticated RPCs and PowerSync download. [The reminder scenarios](../../tests/live/reminder-scenarios.js) invoke `run_due()` directly for deterministic timing and use a fake provider for crash recovery, idempotency, signed webhook delivery and startup catch-up. A browser fixture supplies the device-pending completion request. See the [live harness prerequisites](../../docs/run-pilot.md#reproduce-the-checks).
- An actual `pg_cron` test is in [reminder-cron.sql](../../tests/live/reminder-cron.sql). Run it with `psql -X -f tests/live/reminder-cron.sql` against a fresh disposable PostgreSQL cluster with `shared_preload_libraries=pg_cron` and `cron.use_background_workers=on`. The test applies both migrations and the [opt-in schedule](schedule-reminders.sql). It verifies actual scheduler runs, an overdue title change and outbox row, and suppression after timely completion. The test shortens the schedule to one second and removes it when finished.

The Edge-mode live run sends signed HTTP requests through Deno and PostgREST. It checks valid and invalid signatures, duplicate delivery, unknown accounts, and that an ordinary signed-in user cannot record a provider event directly.
