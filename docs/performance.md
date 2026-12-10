# Task-title performance in local Chromium

The same task screen also has a [packaged Linux Electron comparison](desktop-performance.md) with an offline restart and reconnect.

The [task scale benchmark](task-scale-performance.md) measures the same browser workflow with one task and with 10,000 other tasks and their grants in the source database.

The [browser responsiveness benchmark](browser-responsiveness.md) measures typing and scrolling while four offline edits drain from concurrently mounted task scopes.

## Local measurements

The figures below record the original comparison at `90a5805`. A later change reduced the wait before an upload starts. In a separate test of the two upload settings, the median wait from Save to editable **Synced** fell from 966 ms to 665 ms. [Upload results and reproduction](upload-performance.md)

On 10 December 2026, the pilot showed **Saved on this device** a median **48 ms** after the user clicked Save. Opening the task for the first time took **0.96 seconds** with Editferry and **0.44 seconds** with the direct Supabase app. After an online edit, the title showed **Synced** and was ready to edit again after **0.98 seconds** with Editferry and **0.12 seconds** with the direct app.

All six offline Editferry saves survived a browser restart and synced once on reconnect. The table shows the median (p50) and the time within which 95% of the samples finished (p95). Each API request had a fixed 100 ms delay.

| Elapsed time in ms | Direct p50 / p95 | Editferry p50 / p95 |
| --- | ---: | ---: |
| Fresh navigation → My tasks heading | 317.4 / 1,021.2 | 274.1 / 1,972.4 |
| Fresh navigation → first editable title | 440.5 / 1,126.7 | 955.0 / 5,644.0 |
| Open task click → same editable title | 114.6 / 115.6 | 364.8 / 563.5 |
| Online Save → Saved on this device | No device save | 48.1 / 181.3 |
| Online Save → committed rename RPC response | 112.1 / 134.1 | 710.3 / 1,235.4 |
| Online Save → editable title marked Synced | 115.4 / 144.5 | 982.1 / 1,913.6 |
| Offline Save → Saved on this device | No device save | 47.7 / 181.6 |
| In-flight details click → changed button label | 9.7 / 10.8 | 7.2 / 14.8 |
| Animation-frame gap during online save and sync | 16.7 / 17.2 | 16.7 / 17.0 |

Each arm contributed six opens, six reopens, 24 online edits and six offline attempts. All 48 details clicks occurred during the rename request. The frame distributions cover 180 direct and 1,789 enabled intervals because the enabled saves ran longer. With six launches per arm, startup p95 is the slowest observed run.

The host ran Ubuntu 24.04.5 on an AMD Ryzen 7 PRO 8700GE, Node 24.24.0 and headless Chromium 159.0.8154.6 at 1280 × 800, DPR 1, without CPU throttling.

## What was compared

Both builds use the event-driven web pilot at `90a5805`. They share the task screen, Supabase client, service-worker precache, signed-in actor, one assigned title and authorized rename RPC. The [direct baseline](../tests/performance/direct.js) models an existing online app. It reads the title under RLS, keeps the displayed row in memory and applies the returned revision after the RPC succeeds. Its build excludes the offline engine. The enabled build uses the existing Editferry client, PowerSync SQLite, logical replication and upload service without substitutions.

Each of six pairs alternates which build runs first. Each trial starts a fresh Chromium process and profile. Navigation starts with a generated valid session. After the first title appears, the runner opens the task picker, reopens the same task and performs four sequential renames. It toggles the sync details button during each rename RPC. Both builds receive the same fixed **100 ms delay per outgoing REST or sync HTTP request**. Static files and subsequent chunks of an open sync stream have no injected delay.

For the offline attempt the runner disconnects Chromium, saves, checks the server and reopens the same profile in a new offline process. Editferry must recover the pending title and produce one receipt and revision increase on reconnect. The direct app must report a save error and require a connection to reopen. The runner checks the stored title, revision and receipt count after each online rename.

Times start at navigation or the browser's click event timestamp. Screen times end at the first animation-frame callback that sees the expected rendered state. “Synced” requires both the new displayed title and an editable input containing it. The enabled screen reacts to PowerSync changes and becomes editable after the new revision reaches the local projection. The RPC measure ends at the browser's Resource Timing response end. Frame gaps include intervals overlapping Save through the editable “Synced” title, including local commit, delivery and redraw. Details latency includes only clicks observed during that request.

These measurements cover one foreground headless Chromium tab on a shared Linux host, with a warm backend and one outstanding edit per task. Browser process launch, interactive login and real WAN transit are outside the timings. Native devices, multi-record backlogs and production deployments need separate measurements.

Starting the permission request while SQLite opens cut median warm reopen time from 348 to 249 ms in 12 paired trials. Cold opens varied more. Changing how the worker JavaScript was bundled made little difference. [Startup measurements and reproduction](web-startup-measurement.md)

## Reproduce

From a full clone of the pilot branch, use Node 24 on Linux x64 or Apple silicon macOS. Run this as an ordinary user. The command creates a temporary checkout at your current commit, installs the locked dependencies, and downloads the verified PostgREST binary and Playwright's matching Chromium. Minimal Linux installations need Chromium’s system libraries. [Local test requirements](run-pilot.md#reproduce-the-checks)

```sh
npm run --silent benchmark:web > /tmp/editferry-performance.json
```

To compare a specific commit that contains the benchmark, add `-- <commit>` to the npm command. To measure uncommitted edits instead, install the locked dependencies at the root and in `tests/live`, set `EDITFERRY_POSTGREST_BIN` and `EDITFERRY_CHROMIUM` to your installed binaries, and run `node tests/performance/run.js` directly. With the dependencies and binaries installed, the trials run entirely on loopback.

The [runner](../tests/performance/run.js) starts disposable PostgreSQL, PostgREST, PowerSync and a static gateway on loopback scratch ports. It builds the pilot twice into a temporary directory, creates fresh browser profiles and removes the services, profiles and builds at exit. Standard output contains individual samples, sample counts, nearest-rank p50 and p95 in milliseconds. Progress goes to standard error.
