# Editferry

Editferry is an open-source project exploring how to add offline reads, writes, and sync to existing Supabase apps on mobile and desktop.

**Project status** — Early design. The first SDK release is still ahead.

## First milestone

Open a task while online, disconnect, edit its title, and restart the app. The edit should still be there. When the connection returns, the app should tell the user whether the server accepted the edit or whether it needs attention.

We also want to know what happens if someone edits the same task on another device, the server saves a change but its response never arrives, or a user loses workspace access while offline.

## Design goals

- Use the app's Supabase client, types, and existing server operations.
- Let each app choose the records and fields it keeps on a device and how long someone can access them offline.
- Make it easy for users to distinguish a change saved on their device from one the server has accepted.

## Get involved

Which workflow should keep working when your users lose their connection? Share a real example in [GitHub Issues](https://github.com/MS2110/editferry/issues) or see [how to contribute](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE).
