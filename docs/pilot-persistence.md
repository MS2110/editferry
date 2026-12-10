# Task-title queue and cache recovery

The pilot keeps one unresolved rename per project, actor, workspace and task. A save commits the proposed title, observed revision and immutable PowerSync entry in one SQLite transaction. The screen reports **Saved on this device** after that commit. While delivery is pending a second save waits. The client also blocks a replacement during the short interval between recording the server outcome and acknowledging the PowerSync transaction.

## Supported upgrades

| Starting point or change | Behavior |
| --- | --- |
| A database written by Editferry `fdd5f9a` with common 2.5.1 and web 2.7.2 | Open the same scoped filename on the same origin. PowerSync updates its SQLite views transactionally. The original lease, title, base, operation ID and unversioned rename remain usable. A current, same-actor Supabase session that signed in before the old lease was issued can reopen it offline. Otherwise reconnect for a fresh read check. |
| This revision with the same pinned PowerSync versions | New renames include contract version 1. The adapter receives the original title and base. Nullable local columns hold the login identifier, delivery attempts and any incompatible envelope. |
| Schema replacement interrupted before commit | Relaunch the updated app against the original database. The engine reapplies its schema. The offline upgrade test closes the original browser process inside the schema transaction, then opens a new offline process. |
| Old and new clients using the pilot RPC after removal of a non-projected server column | Both can submit. Keep the v1 access check, authorized rename signature, receipt table and revision semantics available while old edits can exist. Change server implementations behind that contract. |
| A single queued entry with a removed field, changed payload, or unknown operation contract and a matching draft | The client preserves the proposal and original envelope together in the local draft, marks it **Needs attention** and makes no rename call. Review the title against the current record, edit and save a new operation, or choose **Use server title** to discard it. |
| Missing or changed server response contract | An unrecognized read-access response leaves the queue in place. A missing rename endpoint or malformed rename result uses the bounded delivery attempts below. Restore the compatible endpoint before resuming the same operation. |

The browser check uses the exact original JavaScript module from the baseline commit. Both revisions use the pinned PowerSync storage libraries. A different engine version, origin, database filename, downgrade, or removed required title projection needs a separate compatibility run before release. If a server removes title editing altogether, retain an explicit v1 read/rejection path long enough to resolve outstanding proposals. A client cannot infer what a removed business field should become.

## Delivery and recovery

PowerSync processes SQLite transactions oldest first. An unreachable access check leaves the queue and attempt count intact. After an affirmative check, the client commits an attempt before invoking the rename. The pilot RPC has an eight-second timeout and PowerSync retries errors with a five-second delay. A crash or lost response can spend an attempt even when the server already committed. The stable operation ID and server receipt protect retries. Keep receipts for the entire supported replay period, including offline devices and permitted restores.

After five unconfirmed attempts, the next successful access check moves the edit to **Needs attention** and retires its engine entry. The title, ID and base stay on the device. **Retry same edit** grants five more attempts with that same ID and payload. **Use server title** discards the proposal. A confirmed conflict or write rejection keeps the proposal for review. A failed local acknowledgement is retried without another rename once the client has committed its terminal outcome.

For an old-client acknowledgement gap, a later queued draft proves the earlier finished edit was superseded. The uploader advances to the later entry without resubmitting its predecessor. An unversioned valid rename whose draft is missing resurfaces for explicit review. An unreadable database, a transaction with multiple operations, or an unpaired unknown operation requires recovery with a compatible build. Keep the database intact.

## Cache lifecycle

| Event | Records, draft and queue |
| --- | --- |
| Background or inactive app | The pilot removes the task and unsaved editor from the screen. On foreground it rechecks access and the lease before showing the task. Native OS task-switcher snapshots require device testing. |
| Token refresh within the same login | The earliest of the stored deadline, the app’s offline window, the Supabase session expiry and the access token’s `exp` controls access. A missing or invalid expiry locks the task. An online access check can renew it. |
| Expiry or clock before the verification time | The screen hides the title, editor and sync details. The device keeps its last downloaded row and pending edit. Reopening the browser offline keeps the screen locked. Once the same user passes a fresh online check, their pending edit is available again. |
| Sign-out, account or workspace switch | Close the old handle and hide its content. A different scope opens a different verified filename. Returning to the original workspace in the same login may use its valid lease. A new login by the same actor must revalidate online before using a session-bound lease. The server independently checks read and write authorization on replay. |
| Confirmed loss of read access | Atomically delete the scoped draft and persist a content-free denial marker. Then disconnect and clear the engine records and CRUD queue. An unfinished marker forbids renewal. On restart, finish clearing before checking for regrant. A successful regrant starts with an empty scope. |
| Database full, write fails or store cannot open | Keep the app and browser profile intact. Free space, retry access and check the committed title before re-entering an edit. A rejected save keeps the input on screen if the store remains readable. A restored readable store resumes its committed queue. |
| Storage evicted or cleared | Reconnect in the original account to download current server data. A proposal that existed only in the evicted profile can be unrecoverable. |
| Restored profile | A restored unexpired lease and matching session can reopen the copied proposal. Expiry and a clock before verification lock the restored copy. Restoring a pre-denial backup can undo the local denial marker. A disconnected device cannot observe an intervening revoke and regrant. |

The pilot trusts the OS account, browser profile and wall clock. The clear is logical SQLite deletion. A malicious clock rollback within a valid window, forensic recovery, OS screenshots and reversal of local state by a device backup require separate product and device controls. If storage cannot commit the first denial marker, the running handle locks immediately and retries on refresh. A process kill at that point can leave the last committed lease on disk. Stronger guarantees require a trusted revocation or grant-generation mechanism outside that database.

## Reproduce the checks

Run from the checkout with Node 22.13 or newer, `npm ci`, Chromium compatible with the pinned Playwright and the `fdd5f9a` Git object available. Use `EDITFERRY_CHROMIUM` for an existing executable or install the browser with `npx playwright-core install chromium`.

```sh
npm test
node --test tests/persistence/run.js
```

The persistence runner uses the web pilot's IndexedDB-backed PowerSync SQLite implementation in disposable Chromium profiles and the pilot SQL in PGlite. It checks SQLite FULL, a deferred foreign-key failure at COMMIT, interruption during a save/schema upgrade, lost replies, terminal acknowledgement, known and unknown contracts, scoped login, both sides of engine purge, a copied profile, and cleared origin storage. It injects an unreadable-store error and background/foreground visibility events. The live integration runner exercises real Auth, PostgREST and PowerSync service delivery separately.

For native release evidence, install old and new builds on the same physical iOS and Android devices using the same app identifier and database location. Queue a rename offline, upgrade in place, relaunch offline, then reconnect and count authorized receipts. Repeat with low device storage, force-stop during save and purge, OS background/foreground, locked screen, token expiry and the platform's actual backup/restore settings. Browser profile copying and JavaScript bundle generation do not establish native storage durability or device backup exclusions.
