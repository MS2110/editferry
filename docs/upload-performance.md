# Task-title upload scheduling in local Chromium

Reducing PowerSync’s upload throttle from 1,000 ms to 250 ms cut median Save → editable **Synced** by **301 ms (31%)** on 10 December 2026. Each arm ran 24 online saves. For the six first saves after reopening, p50 fell from 1,416 ms to 666 ms. For the 18 immediate follow-up saves, it fell from **965 ms to 582 ms**. Overall p95 was about 1.68 s in both arms. An earlier six-pair run measured 966 ms → 732 ms at p50.

| Interval in ms | Engine default, p50 / p95 | 250 ms, p50 / p95 |
| --- | ---: | ---: |
| Save click → durable save returns | 30 / 235 | 29 / 44 |
| Durable save returns → upload callback starts | 448 / 881 | 57 / 118 |
| Callback starts → access RPC starts | 2 / 2 | 2 / 3 |
| Required access RPC | 103 / 104 | 103 / 104 |
| Access response → authorized rename request starts | 14 / 39 | 14 / 69 |
| Authorized rename RPC, including server receipt | 107 / 152 | 107 / 185 |
| Rename response → outcome stored and batch acknowledged | 31 / 210 | 32 / 448 |
| Batch acknowledgment → first snapshot with downloaded revision | 253 / 717 | 281 / 820 |
| That snapshot → editable frame | 8 / 17 | 10 / 17 |
| **Save click → editable Synced** | **966 / 1,682** | **665 / 1,682** |

The median device-save notice appeared at 48 ms and 47 ms respectively. Both arms issued three requests per save. Each sent 24 access checks, 24 authorized renames and 24 write checkpoints. The four-save bursts, including UI interaction and server assertions, averaged 2.44 and 3.66 requests/s respectively.

In six five-second idle windows per arm after a 1.5-second drain, both recorded zero local upload queue scans, renames and checkpoints. The only idle requests were the screen’s existing ten-second access rechecks. Six fell inside the default arm’s observation windows and one inside the tuned arm’s.

## Engine behavior

A task allows one outstanding rename. The pinned `@powersync/common` 2.5.1 exposes `crudUploadThrottleMs` on `connect()`. In `@powersync/shared-internals` 1.6.1, the engine drains the queue under a lock, waits for the throttle interval (±10% jitter, overlapping the drain), then waits for a CRUD notification. The CRUD wake-up function belongs to the engine implementation. Errors use the separate 5,000 ms retry delay and the pilot’s five-attempt budget.

## Reproduce

Use the local binaries and dependencies from the [original benchmark](performance.md#reproduce).

```sh
node tests/performance/run.js --upload-profile > /tmp/editferry-upload-profile.json
```

Six alternating pairs on Node 24.24.0 and headless Chromium 159.0.8154.6 share one loopback backend and a 100 ms delay per outgoing API request. Both builds instrument the real pilot. The control omits the throttle option. The benchmark timestamps the normal save, upload, completed RPCs, first snapshot with the downloaded revision and editable frame. The projection interval includes the checkpoint and subscription delivery. The gateway counts HTTP requests and the profiler counts engine queue scans. Each trial also saves offline, restarts offline and reconnects. All 12 offline saves and 48 online saves produced one receipt and revision increase each.
