# One task in a larger pilot database

On 10 December 2026, the pilot completed all 16 browser edits across the one-task and 10,001-task datasets. Each fresh download returned exactly one row. Each save advanced the selected task by one revision and wrote one matching receipt. Both timing measures varied widely on the shared host, so the timings leave the effect of source size on the screen uncertain.

| Pair | Open to editable, 1 task | Open to editable, 10,001 tasks | Save to editable Synced, 1 task | Save to editable Synced, 10,001 tasks |
| --- | ---: | ---: | ---: | ---: |
| 1 | 2,095.7 | 3,167.0 | 460.8 | 1,053.8 |
| 2 | 1,406.8 | 1,595.3 | 1,126.1 | 1,008.6 |
| 3 | 1,488.2 | 1,773.1 | 963.8 | 545.2 |
| 4 | 2,635.6 | 1,620.0 | 1,196.9 | 688.3 |
| 5 | 2,717.2 | 1,475.7 | 612.8 | 639.9 |
| 6 | 1,681.5 | 4,121.0 | 611.8 | 662.3 |
| 7 | 1,494.9 | 2,196.1 | 609.5 | 835.5 |
| 8 | 2,126.1 | 1,351.8 | 548.4 | 612.1 |
| Median | 1,888.6 | 1,696.5 | 612.3 | 675.3 |

All times are in milliseconds. The larger fixture was slower in five of eight pairs for each measure. The median of the eight within-pair differences was **+236.7 ms** for open and **+38.8 ms** for save. Those differences summarize the pairs, while the last row summarizes each column independently.

The access and rename RPC medians were slightly lower with the larger fixture. The fresh one-row PowerSync download check took a median 20.0 ms with one task and 33.5 ms with 10,001. Most of the screen wait occurred outside the RPCs. The timing breakdown and the variation across pairs leave the cause of the screen timing differences uncertain.

## The number of readable grants matters

After the timed trials, the runner kept the task rows and other actors' grants fixed and added 800 read grants for the pilot actor. With 1,001 tasks readable by that actor, a fresh stream for the same selected task returned **HTTP 500 (`PSYNC_S2305`)**. PowerSync reported that the stream exceeded its limit of 1,000 parameter-query results. The service applies that budget during intermediate lookups, before returning the selected row. The probe records the result without timing a browser edit under that grant count.

## Reproduce locally

From a full clone with Node 24, run the optional benchmark against the packed SDK from your current commit. It installs the locked dependencies and local test tools, starts disposable loopback services, then removes the databases, builds and browser profiles. [Local prerequisites](run-pilot.md#reproduce-the-checks)

```sh
npm run --silent test:local -- --task-scale > /tmp/editferry-task-scale.json
```

To measure working files, install the locked dependencies at the root and in `tests/live`, set `EDITFERRY_AUTH_BIN`, `EDITFERRY_POSTGREST_BIN` and `EDITFERRY_CHROMIUM`, and run `node tests/live/run.js --task-scale`. The JSON includes every trial, the median paired differences, the measured data shape and the additional grant-count probe.

## Method

The production web build opened the same assigned task as the same signed-in actor, through the public Editferry SDK, the unchanged PowerSync stream and the Supabase rename RPC. Each trial used a new Chromium process and profile with only a valid session preloaded. Timing began at navigation and ended when the task title became editable. The save timing ran from the **Save title** click until the new title was editable and marked **Synced**. Each edit also had to advance the task revision once, create one matching receipt and yield exactly one projected row with the new title on a fresh PowerSync download.

The runner measured eight trials with one task, then added 10,000 synthetic tasks to the same scratch database. It waited until the actor could download a task and grant from that batch, then measured eight more trials. Trials are paired by their position within each group. All timed work used one foreground, headless browser on loopback. Browser process launch, interactive sign-in, backfill, offline replay, native clients and real network transit are outside these timings. The fixed run order and other work on the shared host can influence comparisons.

The recorded run used Ubuntu 24.04.5 x64, Linux 6.8.0-139-generic, an AMD Ryzen 7 PRO 8700GE, Node 24.24.0, Chromium 153.0.8010.12 at 1280 × 720, PostgreSQL 17.12, PostgREST 16.6 and PowerSync 1.29.1. The installed SDK was Editferry 0.0.1-alpha.0. The host's one-minute load average was 27.8–30.0 during the trials.

| Source data | One task | 10,000 added tasks |
| --- | ---: | ---: |
| Tasks | 1 | 10,001 |
| Workspaces | 1 | 10 |
| Tasks in selected workspace | 1 | 1,001 |
| Actors with grants | 1 | 4 |
| Grants | 1 | 11,201 |
| Read and rename / read only / no read | 1 / 0 / 0 | 8,001 / 2,200 / 1,000 |
| Readable by pilot actor across all workspaces | 1 | 201 |
| Readable by pilot actor in selected workspace | 1 | 21 |

Every added task has a readable grant for another actor. The pilot actor can read 200 of the added tasks and has a grant without read permission on another 1,000. The client connection still selects only the single permitted benchmark task.
