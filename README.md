# Editferry

Editferry is an open-source project exploring how to add offline reads, writes, and sync to existing Supabase apps on mobile and desktop.

**Project status.** You can try Editferry with sample tasks today. In our web and Linux desktop tests, you can turn off the network, rename a task, quit the app and reopen it. The new title is still there and shows **Saved on this device**. When the server accepts it, the app shows **Synced** and a second device sees the change.

If two people rename the same task, the app shows both titles and lets the person with the pending edit choose what to do. Each app decides which fields people can keep on their device. The sample allows one assigned task title for 15 minutes after the last online check.

## Edge Functions, scheduled jobs and webhooks

- **Edge Functions** run on the server. The sample app remembers a rename while offline and sends it when the connection returns. If the reply gets lost, the app can send it again. The server recognizes the edit and applies it once. [Try the Edge Function](docs/run-pilot.md#try-the-edge-function-transport)
- **Scheduled jobs** keep running while the device is offline. If a job changes the same task title, the returning user sees a conflict. The app can also show that a reminder was already due when an offline completion reached the server. [Task reminders](examples/server/README.md#deadline-and-offline-completion)
- **Webhooks** carry news from another service, such as a delivery confirmation. The example handles duplicate messages and checks for missed updates when the worker restarts. It uses a fake provider so you can test it without sending anything. [Delivery and webhooks](examples/server/README.md#worker-and-webhook)

## Try the task pilot

The [design proposal](docs/task-pilot.md) describes the 15-minute offline window, permitted fields and server write contract. The [setup and test guide](docs/run-pilot.md) walks through the Expo, desktop web and packaged Linux clients, the local backend and the failure scenarios.

To try the alpha in your own React app, give `useTaskEditor` your existing Supabase client, the selected task and your permission and write functions. The hook handles reconnects, sign-out and offline expiry. [Package setup and example screen](docs/run-pilot.md#use-the-package-from-a-separate-app)

For tested versions, safe upgrades and release decisions, see the [alpha operating guide](docs/alpha-operations.md). To pause editing for a group or check the status of an unsent edit, use the [support guide](docs/sync-controls.md).

From a full clone of the pilot branch, run `npm run test:local` with Node 24 on Linux x64 or Apple silicon macOS. It builds the package from the latest local commit, starts a disposable backend, saves an edit, closes and reopens Chromium offline, and checks that a second browser receives exactly one change after reconnect. The first run downloads the test tools. For the shorter permission and retry checks, run `npm ci` and `npm test`. [Local test requirements](docs/run-pilot.md#reproduce-the-checks)

To check the cost of adding Editferry, run `npm run benchmark:web` in the same clone or `npm run benchmark:desktop` on Linux x64. Both open the same screen with and without offline support, time a rename, and check that a saved edit survives a restart. [Browser measurements](docs/performance.md) · [Packaged Linux measurements](docs/desktop-performance.md)

## Design goals

- Use the app's Supabase client, types, and existing server operations.
- Let each app choose the records and fields it keeps on a device and how long someone can access them offline.
- Make it easy for users to distinguish a change saved on their device from one the server has accepted.

## Get involved

Which workflow should keep working when your users lose their connection? Share a real example in [GitHub Issues](https://github.com/MS2110/editferry/issues) or see [how to contribute](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE).
