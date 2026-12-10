# Browser responsiveness during offline uploads

Across six paired trials, median typing latency was 15.9 ms both idle and draining. Median scrolling latency was 31.2 ms idle and 31.4 ms draining. These times measure when Chromium first observed the expected change in the input or list.

| Condition | Typing samples | Typing p50 / p95 | Wheel samples | Scrolling p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| Idle | 36 | 15.9 / 16.2 ms | 36 | 31.2 / 31.8 ms |
| Draining | 36 | 15.9 / 16.2 ms | 36 | 31.4 / 32.0 ms |
| During at least one rename | 34 | 15.9 / 16.2 ms | 34 | 31.4 / 31.7 ms |
| During at least two simultaneous renames | 25 | 15.9 / 16.1 ms | 23 | 31.4 / 31.7 ms |

Five drain trials peaked at two simultaneous rename requests and one peaked at three. The interval from first rename request to final rename response ranged from 0.55 to 5.63 seconds. All 24 pending edits produced one authorized POST, one matching receipt and one revision increase each. The four edited tasks in each trial downloaded their new revisions and finished with empty queues. The separate closed-scope probe sent zero renames during one second online and one after remount, with one receipt and one revision increase.

The run on 10 December 2026 used headless Chromium 153.0.8010.12 at 1280 × 800 and DPR 1, with Node 24.24.0 on a shared Ubuntu 24.04.5 host with an AMD Ryzen 7 PRO 8700GE. The process tree ran at reduced priority with affinity to six logical CPUs. These measurements cover short scripted input bursts in a warm tab with five mounted scopes and fixed loopback transit time. Browser, device, host screen and network differences can change the timings.

## What ran

The benchmark runs the packed SDK in a private React fixture. One actor in one workspace opens five assigned task scopes using `useTaskEditor`, PowerSync and SQLite. Four of those scopes each save one distinct task title while Chromium is offline. The fifth displays the foreground task. The foreground text field and its rendered draft are local to the fixture and are left unsaved. The list includes the four mounted task statuses and 72 fixed rows.

The idle and draining trials use the same warm browser tab, React screen, list and task scopes. The assigned titles and revisions progress as edits sync. Each pair reverses which condition runs first. Draining trials start the input sequence when a second rename POST reaches the gateway while another is still open after reconnect. The gateway adds 200 ms before forwarding each rename to PostgREST so a short burst can overlap requests repeatably. Authorization, SQLite transactions, replication and the rename itself use the normal path.

Playwright presses six keys and sends six wheel movements. It waits for the text and scroll position to update after each pair of actions. For each key, the browser clock measures from the trusted keydown timestamp to the first animation-frame callback that sees both the expected input value and React’s displayed draft. For each wheel movement it measures from the trusted wheel timestamp to the first frame callback that sees the requested 72-pixel change in list scroll position. The runner verifies the final text and scroll offset. The timing covers browser events and DOM observations.

The JSON counts a sample as overlapping when its event timestamp falls between a rename’s Resource Timing request start and response end on the same browser clock. This interval includes the modeled transit time and time awaiting the server. Percentiles use nearest rank.

Each draining trial verifies one pending operation per edited task in SQLite before reconnect, exactly one authorized POST and matching receipt per operation, one server revision increase per edited task, and the downloaded revisions and empty queues afterward. The pilot opens the selected task. The benchmark host deliberately keeps five scopes mounted so the four queues can drain concurrently. A separate probe closes one pending scope, checks that reconnect leaves the server unchanged while it is closed, then remounts it and checks one delivery.

## Reproduce

Run from a full clone with Node 24 and the [local test prerequisites](run-pilot.md#reproduce-the-checks). The command uses the selected commit, packs the SDK and runs only this benchmark. Use `EDITFERRY_CHROMIUM` and `EDITFERRY_POSTGREST_BIN` to reuse installed tools.

```sh
npm run --silent benchmark:web -- --responsiveness > /tmp/editferry-responsiveness.json
```

The browser and disposable PostgreSQL, PostgREST and PowerSync services communicate over loopback. PowerSync has its own HTTP origin so its five long-lived streams leave HTTP/1.1 connections available for REST requests and write checkpoints. The run uses generated fixture data and removes its browser profile and services on exit. JSON on standard output contains individual samples, trial counts and timings. Progress goes to standard error.
