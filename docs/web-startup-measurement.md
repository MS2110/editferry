# Web task startup measurement

Bundling the SQLite worker’s JavaScript into one file gave essentially the same opening times as the pilot at `d007001`. On a fresh browser profile, the median wait for an editable title was **1,133 ms** with the existing build and **1,136 ms** with the single-file worker. Reopening the same task took **365 ms** in both builds. The slowest of the six fresh opens took 1.40 seconds with the existing build and 1.72 seconds with the single-file worker. We kept the existing build. The table gives the median (p50) and the slowest of six trials (p95).

| Elapsed time in ms | Split worker p50 / p95 | Inline worker p50 / p95 |
| --- | ---: | ---: |
| Cold navigation → My tasks heading | 327.8 / 400.0 | 312.9 / 368.3 |
| Cold navigation → first editable title | 1,133.3 / 1,402.9 | 1,135.7 / 1,721.6 |
| Cold worker creation → start of access RPC | 357.3 / 474.1 | 332.4 / 786.7 |
| Cold access RPC | 103.9 / 126.5 | 103.9 / 105.2 |
| Cold access reply → editable title | 289.1 / 473.1 | 214.9 / 634.9 |
| Warm Open task click → editable title | 364.7 / 415.1 | 364.8 / 381.3 |
| Warm Open task click → new worker creation | 2.2 / 3.4 | 2.2 / 2.7 |
| Warm worker creation → start of access RPC | 97.1 / 121.2 | 94.1 / 113.9 |
| Warm access RPC | 103.1 / 106.1 | 103.4 / 104.2 |
| Warm access reply → editable title | 153.7 / 187.7 | 160.9 / 169.0 |

In this bundling experiment, the app restored the signed-in session and created the task-scoped SQLite worker. Both builds initialized SQLite and checked for a pending purge before sending the access RPC. Once access is verified, it writes a renewed lease and connects PowerSync. A fresh profile then waits for the task's first local projection. In the split build, the gateway saw cold stream requests start 50.1 ms after the access reply at p50. The stream took another 105.0 ms to send its first bytes to the gateway. The editable title appeared 110.4 ms after those bytes at p50. Those bytes can contain stream metadata. On warm reopen the local row already exists, and the screen still opens a fresh worker, verifies access, and reconnects before showing the title.

The inline build removes separate requests for the IndexedDB VFS, its helper and WA-SQLite JavaScript. The cold worker loads about 171 KB of JavaScript across four files in the split build and 515 KB in one file in the inline build. The 2.28 MB WA-SQLite binary stays a separate fetch. The six cold paired deltas (inline minus split) were +588.3, −90.6, −51.6, −398.4, +209.5 and +166.8 ms. The split build keeps unused SQLite variants outside the worker's initial JavaScript.

## Reproduce

From a full clone of the pilot branch, run the following command with Node 24. It installs the test tools and measures your current commit in a temporary checkout. [Local requirements](performance.md#reproduce)

```sh
npm run --silent benchmark:web -- --startup > /tmp/editferry-web-startup.json
```

The runner alternates order over six pairs, with a new Chromium process and storage profile per arm and a disposable loopback backend. The only build override is Vite worker output's `inlineDynamicImports` setting. Cold time starts at navigation with a valid test session and empty application storage. Warm time starts at Open task after the first measured navigation and offline shell activation, in the same profile. Both endpoints use the first animation frame with the expected editable title. REST and sync requests receive 100 ms of added delay. Static assets have no added delay and are served uncompressed.

Measured on the shared Linux host with a Ryzen 7 PRO 8700GE, Node 24.24.0, and headless Chromium 159.0.8154.6 at 1280 × 800. Each p95 is the slowest of six samples. Stage percentiles come from separate distributions and do not add up to the total. The worker interval includes SQLite initialization, local checks and request preparation. The gateway stamps stream arrivals on the host clock. A shared host, one task, and loopback delivery limit what these results say about browser or network performance elsewhere.

## Overlapping the permission check with SQLite startup

Across 12 alternating pairs on the same task screen, starting the access RPC during SQLite startup reduced median time to the first editable title by 106 ms cold and 99 ms on reopen. Both arms used the split worker, the same gateway and the same 100 ms delay per REST or sync request. The runner substituted the sequential SDK entry from `c9531e7` for the baseline build.

| Elapsed time in ms | Sequential p50 / p95 | Overlap p50 / p95 |
| --- | ---: | ---: |
| Cold navigation → editable title | 897.0 / 1,177.1 | 791.4 / 1,091.0 |
| Cold worker creation → access request | 243.5 / 538.4 | 2.0 / 2.6 |
| Cold access request → reply | 103.7 / 124.3 | 102.4 / 109.2 |
| Cold access reply → editable title | 233.0 / 313.1 | 407.0 / 574.4 |
| Warm Open task click → editable title | 348.3 / 364.6 | 249.1 / 265.3 |
| Warm worker creation → access request | 86.3 / 98.3 | 0.8 / 1.0 |
| Warm access request → reply | 103.3 / 104.3 | 103.2 / 103.9 |
| Warm access reply → editable title | 155.1 / 158.8 | 143.7 / 159.5 |

The first cold title appeared sooner in 9 of 12 pairs and the warm title in all 12. The cold reply now arrives while SQLite is still opening. Cold timings varied on the shared host. In an exploratory six-pair run, overlap improved all six warm reopens but only two cold opens.

A repeat on the integrated branch (`17bb47d`) found a median warm reopen of 348 ms before and 265 ms after the change, with 10 of 12 pairs faster. Median cold open fell from 1,107 to 1,040 ms, while the slowest cold open rose from 4.40 to 4.63 seconds. These timings cover one task in desktop Chromium.

A grant takes effect after the app checks the local database and confirms the same login is still active. A confirmed denial hides the title immediately. If a previous revocation interrupted cleanup, the app finishes clearing the data and checks access again before reopening the task. Apps using the rollout switch still check it before requesting access.

Run `npm run --silent benchmark:web -- --permission` to repeat the comparison locally. The JSON output includes each pair and its timings.
