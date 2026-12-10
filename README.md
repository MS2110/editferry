# Editferry

Editferry is an open-source project exploring how to add offline reads, writes, and sync to existing Supabase apps on mobile and desktop.

**Project status** — An experimental task-title workflow runs on PowerSync and Supabase. The public API and first SDK release are still ahead.

## First milestone

Open a task while online, disconnect, edit its title, and restart the app. The edit should still be there. When the connection returns, the app should tell the user whether the server accepted the edit or whether it needs attention.

We also want to know what happens if someone edits the same task on another device, the server saves a change but its response never arrives, or a user loses workspace access while offline.

## Try the task pilot

The [design proposal](docs/task-pilot.md) describes the 15-minute offline window, permitted fields and server write contract. The [setup and test guide](docs/run-pilot.md) walks through the Expo and desktop web clients, the local backend and the failure scenarios.

To try the alpha from another app, follow the [package integration example](docs/run-pilot.md#use-the-package-from-a-separate-app).

From the repository root, run `npm ci` and `npm test` for the permission and retry checks. The live browser test also drops a successful server response, restarts a browser process offline and checks the title on a second device profile.

## Design goals

- Use the app's Supabase client, types, and existing server operations.
- Let each app choose the records and fields it keeps on a device and how long someone can access them offline.
- Make it easy for users to distinguish a change saved on their device from one the server has accepted.

## Get involved

Which workflow should keep working when your users lose their connection? Share a real example in [GitHub Issues](https://github.com/MS2110/editferry/issues) or see [how to contribute](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE).
