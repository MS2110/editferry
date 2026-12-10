# Task-title performance in packaged Linux Electron

On 10 December 2026, six alternating pairs compared two Linux x64 packages built from the same pilot screen. Both opened the same task as the same signed-in actor and used the authorized rename RPC. The [direct client](../tests/performance/direct.js) read through Supabase RLS and applied a rename after the RPC returned. Editferry used its local PowerSync SQLite database and the 250 ms upload throttle.

## Results

The table measures the pilot at `17bb47d`, before it used the React hook. Times are in milliseconds. Each cell shows the median and nearest-rank p95. For the six launch and reopen samples per arm, p95 is the slowest observed run.

| Elapsed time | Direct p50 / p95 | Editferry p50 / p95 |
| --- | ---: | ---: |
| Fresh-profile launch → first editable title | 384.3 / 553.3 | 1,077.1 / 3,843.6 |
| Fresh renderer navigation → first editable title | 271.6 / 451.8 | 965.1 / 3,746.3 |
| Warm Open task click → editable title | 114.0 / 114.8 | 280.9 / 446.9 |
| Online Save → Saved on this device | — | 47.6 / 97.0 |
| Online Save → committed rename RPC response | 113.4 / 243.3 | 333.2 / 438.5 |
| Online Save → editable title marked Synced | 128.8 / 247.7 | 697.7 / 914.8 |
| Offline Save → Saved on this device | — | 63.8 / 184.5 |
| In-flight details click → changed button label | 6.8 / 8.9 | 9.0 / 15.2 |
| Animation-frame gap during online save and sync | 16.6 / 17.5 | 16.5 / 17.5 |

All 48 details clicks occurred during the rename request. The frame-gap summary covers 200 direct and 1,028 Editferry intervals. Editferry saves stayed in flight longer and contributed more frames. A separate six-pair check on the same pilot produced Editferry medians of 0.93 s for launch, 264 ms for reopen, 47 ms for the online device notice and 581 ms for editable **Synced**. Its longest launch took 6.25 s. Both runs retained the slow launches.

All 48 online saves advanced the server revision and added one rename receipt each. Each of the six Editferry drafts in the table survived a full quit and offline relaunch with the server unchanged. Reconnect made the saved title editable and **Synced** and produced one title change, one revision increment and one receipt per draft. In pair 1, the server went from **Review task brief · revision 5** at revision 5 with 8 cumulative receipts to **Review revised brief offline** at revision 6 with 9 receipts. The six direct attempts reported a save error while offline, required a connection after relaunch and recovered the prior server title on reconnect.

A repeat at `35312e9` used the packaged React hook in both apps. The median time from launching the app to an editable title was 291 ms for the direct app and 738 ms for Editferry. Median warm reopen was 115 ms and 266 ms respectively. Editferry showed **Saved on this device** in 47 ms online and an editable **Synced** title in 631 ms. Its slowest launch took 4.24 seconds. All six offline edits survived a full restart and added one revision and one receipt each on reconnect.

## What the run measured

Each arm ran six fresh-profile launches, six warm reopens, 24 online saves and six offline attempts. The backend started before the first trial and was reused throughout. The gateway added 100 ms per REST or PowerSync request. The synthetic session bootstrap, local CORS preflights, packaged assets and later chunks of an established stream had no injected delay.

A fresh-profile launch starts a new Electron process with empty app storage and creates the signed-in fixture session before rendering the pilot. The host filesystem cache and backend stay in place between trials. Process launch timings span the automation launch call to the first editable frame in the renderer. Renderer timings start at navigation. Warm reopen starts when **Open task** is clicked from the picker in the same process, after the first title has loaded. Installation and interactive sign-in are outside the measurements.

Screen timings end at the first animation-frame callback that sees the expected UI state. For **Synced**, the new title also has to be editable. The server response timing comes from Chromium Resource Timing. The runner toggles the existing sync details button while each rename request is outstanding and records the next frame with the changed label.

The shared host ran Ubuntu 24.04.5 x64, Linux 6.8.0-139-generic and an AMD Ryzen 7 PRO 8700GE. App 0.0.1 used Electron 45.7.0, Chromium 156.0.8078.129 and embedded Node 24.23.0. The runner used Node 24.24.0 and local PostgREST 16.6. Both arms used X11 under a 1280 × 800 × 24 Xvfb display with a 900 × 693 renderer at device pixel ratio 1. GPU acceleration and background networking were disabled by launch flags. The run shared the CPUs with other workloads and used no CPU throttling in the harness.

The benchmark requested the Chromium OS sandbox by default. On this host the packaged helper lacked root ownership and setuid mode, and an unprivileged user-namespace check failed. The measurements used Playwright's `--no-sandbox` launch. The package kept its existing renderer preferences, including context isolation and disabled Node integration. The results describe this virtual display, one outstanding edit and a disposable backend. A sandbox-enabled launch, a hardware-accelerated desktop and real WAN transit remain unmeasured.

## Reproduce

From a full clone on Linux x64 with Node 24 and Electron's system libraries, run the following command on a sandbox-capable X11 desktop. It installs the locked dependencies in a temporary checkout at HEAD, packages both clients and starts disposable loopback services. Set `EDITFERRY_POSTGREST_BIN` to reuse an existing PostgREST binary.

```sh
npm run --silent benchmark:desktop > /tmp/editferry-desktop.json
```

The measured configuration used `xvfb-run` and `xauth`. Run the same command under Xvfb with the measured sandbox setting for a disposable local benchmark. The redirection runs inside the display wrapper to keep progress text out of the JSON.

```sh
EDITFERRY_DESKTOP_NO_SANDBOX=1 xvfb-run -a -s '-screen 0 1280x800x24' \
  sh -c 'exec npm run --silent benchmark:desktop > "$1"' sh /tmp/editferry-desktop.json
```

To measure local edits, run `npm ci`, `npm ci --prefix tests/live` and `npm ci --prefix examples/desktop`. Set `EDITFERRY_POSTGREST_BIN` and replace `npm run --silent benchmark:desktop` in the command with `node tests/performance/run.js --desktop`. The [runner](../tests/performance/run.js) emits the per-trial samples, distributions and server states before and after reconnect.
