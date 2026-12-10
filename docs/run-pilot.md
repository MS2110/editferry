# Run the task pilot

Use fictional records in a disposable development project. The two example clients import the same workspace package, `editferry@0.0.1-alpha.0`. Run `npm ci` at the repository root with Node 22.13 or later. The package has no published release.

## Set up the backend

The sample uses ordinary Supabase Auth. Keep the sign-in flow and Supabase client your app already has. PowerSync verifies the user's token, and the download rule uses the standard user ID to check who may read the task. [Sample download rule](../powersync/sync-config.yaml)

1. Start a local Supabase project with email/password auth on your own machine and create a confirmed test user. For a fresh CLI checkout, `supabase init`, `supabase start` and `supabase migration up --local` create the stack and apply the pilot migration. On a Square-managed checkout, use the project's managed preview and `npx supabase migration up`.
2. Run the SQL below as the development database owner. Replace the bracketed value with the test user's ID. Sign in with that same account on both devices. A second confirmed account without a grant exercises account switching.
3. Give PowerSync a direct logical-replication connection. With WAL level `logical`, create a login with `REPLICATION BYPASSRLS`, grant it schema usage and SELECT on the two published tables, and create the publication shown below. Provision its password through your local secret manager. Use a separate database for bucket storage with a login that can create and manage its tables. Keep receipts outside the publication.
4. Configure the service environment. `PS_SOURCE_URI` is the replication connection, `PS_STORAGE_URI` is the bucket database, and `PS_SUPABASE_JWKS_URI` is your project's `/auth/v1/.well-known/jwks.json`. Use asymmetric Supabase Auth signing keys and the authenticated audience. Supply container-reachable hostnames, such as `host.docker.internal` for local host services. Set `PS_DATABASE_SSLMODE=disable` only for isolated local database connections. The service defaults to verified TLS in the Compose example.
5. On your own development machine, run `docker compose -f powersync/compose.yaml up -d`. Forward the loopback service on port 8080 through a device-reachable HTTPS endpoint for the phone. The PowerSync service needs its own route through that proxy, including streaming responses. Point the clients at the external service and Supabase URLs. [PowerSync self-hosting](https://docs.powersync.com/intro/self-hosting) · [Supabase integration](https://docs.powersync.com/integrations/supabase/guide)

```sql
insert into public.editferry_tasks (id,workspace_id,title,private_notes)
values ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
        'Review the task brief', 'Server-only example')
on conflict (id) do nothing;

insert into public.editferry_task_grants (user_id,workspace_id,task_id,read_title,rename_title)
values ('<test-user-uuid>', '10000000-0000-4000-8000-000000000001',
        '20000000-0000-4000-8000-000000000001', true, true)
on conflict (user_id, workspace_id, task_id) do nothing;

-- For a new, dedicated pilot database. If the publication already exists,
-- add only the missing tables after inspecting its current membership.
create publication powersync for table public.editferry_tasks, public.editferry_task_grants;
```

## Upgrade a running PowerSync pilot

If the current-title migration is already installed, start at step 2. The fix for accounts with more than 1,000 readable tasks changes only the PowerSync rule.

1. Apply `20261210141607_current_task_title_download.sql` to the existing source database while the old rules are still running. PostgreSQL writes a new key for every task and builds a unique index. On a large task table, time this step on a representative copy before scheduling the upgrade. [PostgreSQL column defaults](https://www.postgresql.org/docs/17/ddl-alter.html#DDL-ALTER-ADDING-A-COLUMN)
2. Replace `powersync/sync-config.yaml` with the updated file, then restart PowerSync. For the pilot Compose service, run `docker compose -f powersync/compose.yaml restart powersync`. Keep the same source and bucket storage databases, service URL and client profiles. [PowerSync's file-based example](https://github.com/powersync-ja/self-host-demo/blob/main/demos/supabase/powersync/sync-config.yaml)
3. Expect a brief interruption in sync while PowerSync restarts, then allow time for it to replicate and activate the new rules. Reconnect with the original profile and check that any pending rename syncs once and appears on a second client. A fresh download should deliver only the current authorized title and its `id` and `title_version`.

## Open the clients

| Client | Build and run |
| --- | --- |
| Desktop web | Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` and `VITE_POWERSYNC_URL`. Run `npm run build:web`. Serve `examples/web/dist/` at the root of a dedicated HTTPS origin or localhost. Open it online once so its service worker can install the app shell and SQLite assets. |
| Packaged Linux desktop (x64) | Build the web client with the same settings, then run `npm ci --prefix examples/desktop` and `npm run package --prefix examples/desktop`. Copy the whole `examples/desktop/dist/Editferry-linux-x64` directory to your installation location and open its `editferry` executable. Keep the same OS user and profile when you reopen it. The app includes its web files, workers and SQLite runtime. Allow the origin `editferry://app` on your Supabase and PowerSync gateways, including preflight requests. |
| Expo mobile | Set `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and `EXPO_PUBLIC_POWERSYNC_URL` to device-reachable addresses, then from `examples/mobile` run `npx expo run:android --variant release` or `npx expo run:ios --configuration Release` on a machine with the native toolchain. Use a build with an embedded bundle so it can start without Metro. The pilot uses native OP-SQLite and SecureStore. |

Supply only a Supabase publishable key to either client. Log in and wait for the task title and **Synced** on both. The default task matches the SQL fixture. Use **Change workspace or task** to open another granted scope. Keep ports, HTTPS origin and app installation stable between runs so the device reopens the same database.

## Try the Edge Function transport

The desktop web pilot uses the RPC transport by default. To try the Edge Function on a disposable local Supabase stack, apply the pilot migration and run `supabase functions serve editferry-rename-task`. Build the web client with `VITE_EDITFERRY_RENAME_TRANSPORT=edge` in addition to the public settings above. Both builds use the same local queue and application RPC. [Supabase CLI quickstart](https://supabase.com/docs/guides/functions/quickstart)

The function reads the project's built-in `SUPABASE_URL` and default publishable key, with the legacy anon key as a fallback for older local stacks. The browser sends the current user's bearer token through `supabase.functions.invoke`. The function checks the user with Auth and forwards the token to the rename RPC. Privileged receipt access stays inside the database transaction. There is no service-role key or direct database connection in the client or this function. [Supabase function environment variables](https://supabase.com/docs/guides/functions/secrets)

## Reproduce the checks

For the full local browser check, run `npm run test:local` from a full Git clone on Linux x64 or Apple silicon macOS with Node 24. Run it as an ordinary user. It fetches the locked npm packages, the verified Auth and PostgREST binaries, and Chromium. A minimal Linux installation also needs Chromium’s system libraries (install them once with `npx playwright-core@1.65.2 install-deps chromium`). The check works on the current **commit** in a temporary directory, including commits you have not pushed. No cloud account is needed. The commands below run individual checks against your working files.

- `npm test` exercises the migration's permissions, projection, receipt replay, conflicts, account checks and the client's lease boundaries.
- `npm run bundle:mobile` exports the iOS and Android Hermes bundles. Use the [installed mobile restart test](#run-the-installed-mobile-restart-test) to exercise native storage and a full process restart.
- Run `npm run test:local -- --mobile-renewal` to check automatic session renewal with a pending mobile rename using the packed SDK. With the local live harness and binaries already installed, run just the scenario with `node tests/live/run.js --mobile-renewal`.
- Run `npm run test:local -- --mobile-outage` to save a rename, lose access to every service, and restart after sign-in expires. With the local tools already installed, run `node tests/live/run.js --mobile-outage`.
- With Node 24, install the live harness with `npm ci --prefix tests/live`. Provide standalone Supabase Auth and PostgREST executables via `EDITFERRY_AUTH_BIN` and `EDITFERRY_POSTGREST_BIN`, and a Chromium executable via `EDITFERRY_CHROMIUM`. Run `node tests/live/run.js` as an ordinary user. The harness provisions disposable PostgreSQL databases, runs real auth, RPC and replication services, builds the desktop app and uses separate browser profiles. Credentials are generated for that run. It cleans up the processes and profiles on completion. The tested standalone binaries are available from the [Supabase Auth 2.198.0 release](https://github.com/supabase/auth/releases/tag/v2.198.0) and the [PostgREST 16.6 release](https://github.com/PostgREST/postgrest/releases/tag/v16.6).
- Run `npm run test:local -- --upgrade` from a full clone to test the packed SDK through a server upgrade. It starts the schema and rules from `4c84104`, saves an offline rename, then applies the migration and restarts PowerSync against the same databases. It checks a fresh download, reconnects the original profile and verifies the receipt and second client's title. With the local tools already installed, run just this scenario with `node tests/live/run.js --upgrade`.
- To test just the switch from the earlier task download rule, run `EDITFERRY_UPGRADE_FROM=6b51193 npm run test:local -- --upgrade`. To check the updated rule with 1,001 readable tasks, run `npm run test:local -- --task-scale`.
- With Deno 2 available, run `EDITFERRY_RENAME_TRANSPORT=edge node tests/live/run.js` with the same prerequisites. Set `EDITFERRY_DENO_BIN` if Deno is outside your PATH. This adds the real function handler in a loopback Deno process and routes browser uploads through it. The checks cover a dropped acknowledgement with a second profile observing the single accepted revision, concurrent calls, a fresh session for the original actor, a mismatched account, changed grants, and the shared receipt across Edge and RPC delivery.

| Device check | Expected observation |
| --- | --- |
| Enable airplane mode, save a new title, fully quit and launch offline | The saved title reopens as **Saved on this device**. |
| Reconnect and leave the other device open | **Synced** appears and the second device receives the title. In the live harness the gateway drops the first successful upload response, then verifies one receipt and one revision increment. |
| Save on the offline device, then rename on the online device | The offline device reports **Needs attention** on reconnect and shows the winning title beside its proposal. Keep the server title or submit a revised one. |
| Remove rename permission before reconnect | The server title stays intact. The proposal remains visible as **Needs attention**. |
| Remove read permission before reconnect | The old scope is purged, a content-free notice explains the discarded edit and the server title stays intact. |
| Sign out while pending, then sign in as the other account | The new account opens its own database. Only the original account can resume its queued edit after revalidation. |
| Leave the original device disconnected for 15 minutes | The task locks until access is verified again. |

To run the Linux desktop check, install the desktop dependencies above and use `EDITFERRY_TEST_DESKTOP=1 node tests/live/run.js`. It builds the app with the test backend settings, copies it into a temporary installation directory, and launches the executable twice with the same profile. The second launch starts with the network blocked. A fresh Chromium profile observes the result on reconnect. A headless Linux machine needs a virtual display (for example `xvfb-run -a`) and Electron's runtime libraries, including GTK 3.

### Update a web app with a pending edit

Deploy the next build at the same web address. Open tabs keep using their installed version. If the update stops halfway through, the previous version can still open offline. Once the full update has downloaded, close all tabs for that app and reopen it in the same browser profile. While offline access is still valid, the new version shows the edit as **Saved on this device**. Reconnect and check for **Synced**.

Run `npm run test:local -- --shell-update` to repeat the check. It builds two versions with the packed Vite plugin and interrupts the download of a SQLite file. Chromium starts both versions offline in turn, recovers the same pending edit and sends it once when the connection returns. Both builds use the same local database schema.

### Automatic mobile session renewal

Allow about three minutes for the renewal scenario plus dependency installation and the packed checks. Local Auth issues a 150-second token. The sign-in service stays reachable while task reads and uploads are offline. After the app returns to the foreground, Supabase automatically renews the login. The title still locks when its original offline window ends. Once the app verifies task access online, it sends the pending edit. The gateway drops the first successful reply. The check requires two upload attempts by Editferry, one saved change, one receipt and the updated title on a second client.

In the full outage check, the sign-in service also goes offline. The test waits for the 150-second login to expire and then closes and reopens the app. It shows **Sign in** and hides both the downloaded title and the pending title. When the connection returns, Supabase renews the editor’s login, the app checks access again, and the original edit reaches the server once. A second user whose login was revoked must sign in again to see the updated title.

Both checks run the mobile sample in Chromium against local Supabase and PowerSync services. The app files stay available on restart, as they would in an installed release. The tests simulate app state, connectivity and SecureStore. Android and iOS process suspension, native event timing and native storage behavior require an installed build. The Expo example manages Supabase’s refresh timer with AppState. An integrating app continues to manage the Supabase client it gives Editferry. [Supabase guidance on automatic refresh](https://supabase.com/docs/reference/javascript/auth-startautorefresh)

## Run the installed mobile restart test

Use a clean development machine with Node 24.15 or later in the Node 24 series and a connected Android test phone, a booted Android emulator or an available iPhone simulator. Unlock the device and leave the app in the foreground during the test.

| Target | Native tools |
| --- | --- |
| Android | x64 Linux, JDK 17, `ANDROID_HOME` pointing at an SDK with platform 36, Build Tools 36.0.0 and NDK 27.1.12297006, and Platform Tools on `PATH`. Use a 64-bit API 36 test phone over USB or an API 36 x86_64 emulator such as Pixel 6. |
| iOS | Apple silicon macOS, Xcode 26.3, the iOS 26.2 simulator runtime, and CocoaPods. Use an iPhone 17 simulator. |

From the repository root, install the app dependencies, isolated backend tools and Chromium observer.

```sh
npm ci
npm ci --prefix tests/live
bash tests/live/mobile/install-tools.sh
npx playwright-core install chromium
```

On Apple silicon, the installer also verifies and unpacks Appium’s iPhone simulator test driver. The test uses this prebuilt driver when it connects to the installed app. [Appium’s setup guide](https://appium.github.io/appium-xcuitest-driver/latest/guides/run-prebuilt-wda/)

On a clean Linux machine, use `npx playwright-core install --with-deps chromium` to install Chromium's system libraries too. For a USB test phone, enable USB debugging and accept the developer machine’s authorization prompt on the phone. Set `android_serial` to the phone or emulator serial listed as `device` in `adb devices`. On iOS, set `simulator_udid` from `xcrun simctl list devices available`. The runner starts the selected simulator after the backend is ready and the release has built. [Android device setup](https://developer.android.com/tools/adb#Enabling)

```sh
node tests/live/run.js --mobile android "$android_serial"
node tests/live/run.js --mobile ios "$simulator_udid"
```

The runner builds and installs a Release app with an embedded bundle and a unique application ID. It provisions disposable PostgreSQL, Supabase Auth, PostgREST and PowerSync processes on loopback. A separate local gateway cuts the app off from all of those services while a fresh Chromium profile stays online as the second client. The test saves a title offline, terminates the native app, relaunches offline, and checks for **Saved on this device** and zero server receipts. On reconnect the gateway drops the first successful upload response. The run requires a successful retry, precisely one receipt and revision increment, and the new title in Chromium.

After `npm ci` in the repository root, run `node tests/live/mobile/check-staging.js` to check both phone builds locally. It uses the installed runner’s staging code, runs Expo prebuild and checks that both Hermes bundles contain the test configuration. Metro follows the mobile example’s usual imports. This step runs on a development machine without a phone backend or device.

The account and expiry checks queue another edit and wait for the full 15-minute offline access window. They check that the title stays hidden after an offline restart and while signed in as an unassigned account. When the original account signs in and revalidates, the queued edit must reach the second client.

For the conflict and read revocation checks, Chromium signs in as a separate reader. An authoritative server write changes the title while the phone has an offline proposal. On reconnect the phone shows **Needs attention**, explains the conflict and shows both titles. **Use server title** resolves it with one conflict receipt and no extra revision. The runner then queues another edit offline and removes the phone account's read grant. The phone must confirm removal, hide the title and editor, and show the same denial after a full offline restart. The reader receives a server title written during the revocation. After regrant, the phone downloads that title and returns to **Synced**, with zero rename requests or receipts from the discarded proposal. The runner removes its test app and temporary backend when it finishes.

Run `npm run test:local -- --mobile-browser` from the repository root to try the same conflict and access checks locally. This command packs the SDK, installs the [local test tools](#reproduce-the-checks) and opens two separate Chromium profiles against a disposable backend. It checks that both titles appear during a conflict. After read access is removed, it checks that the title stays hidden across an offline restart and that the discarded edit never reaches the server. Use the installed test above to check Android and iOS storage and app restarts.

Use the local commands above during development. For one combined hosted run after a batch is ready, a maintainer can create the `run-mobile-restart` label and apply it to the pull request. Applying the label starts Android and iOS together. To run a later batch, remove and reapply the label. Once the workflow is on the default branch, maintainers can also start it from the Actions tab. The [mobile workflow](../.github/workflows/mobile-restart.yml) uses disposable test accounts. The installed scenarios still need their first successful Android and iOS run.

## Run from a fresh checkout

Clone the public repository and check out the pilot branch. On December 10 the shared server ran the commands below from a fresh clone of `fdd5f9a`. Both release bundles built, and the two-browser test passed. Square Control reported that this checkout had no registered preview, so the test used the isolated backend described above.

```sh
git clone --branch prototype/offline-task-title https://github.com/MS2110/editferry.git
cd editferry
npm ci
npm ci --prefix tests/live
npm test
npm run build:web
npm run bundle:mobile
# Set the three executable paths listed under “Reproduce the checks”.
node tests/live/run.js
```

## Verification record · December 10, 2026

The isolated run used PostgreSQL 17.12, Supabase Auth 2.198.0, PostgREST 16.6, PowerSync Service 1.29.1 and the PowerSync web SDK 2.7.2. Two Chromium 153 profiles used independent on-disk databases. The test stopped the first browser process, relaunched its profile with network access disabled and read its pending title. After the gateway dropped the successful write response, retry left the database at revision 2 with exactly one receipt. The other profile displayed the new title.

A separate in-place run upgraded the PowerSync rules from `4c84104` to `939ec2a` using the same two databases. The replacement process activated the new rules about 3.2 seconds after restart began on loopback. Before the cutover a fresh download contained revisions 1 and 2. Afterward it contained only revision 2 for the authorized account. The original profile reopened with the draft offline. Reconnecting wrote one receipt for that operation, and the already-open second profile received revision 3.

The run also passed a conflict between two authorized users, a write-permission rejection, a read revocation, an account switch with pending work, an offline workspace switch, and expiry of the simulated 15-minute window. Inspection of a complete PowerSync download confirmed the task ID, title and title revision were the only record fields. The unassigned user and wrong-workspace requests each received zero rows.

Expo prebuild, native module discovery and release Hermes bundle embedding passed for iOS and Android. A separate build exported the mobile app for both platforms with NetInfo and with Expo Network. A startup check with native storage bridges stubbed also restored a valid session offline. Native force-quit and relaunch still require an installed build on a device or emulator.

The mobile example stores its sign-in session in SecureStore. Some phone versions can reject large values. The example splits each session into writes of at most 2,000 UTF-8 bytes and switches to the new copy after every piece has been saved. The local test signs in through Supabase Auth, restarts the client, refreshes the session and signs out using a storage substitute that rejects writes above 2,048 bytes. An adopting app can keep its existing Supabase client and sign-in storage. [Sample storage adapter](../examples/mobile/auth-storage.mjs) · [Expo SecureStore](https://docs.expo.dev/versions/v55.0.0/sdk/securestore/)

The packaged Linux x64 app (0.0.1, Electron 45.7.0) passed full quit, offline launch, retry, conflict, expiry, loss of access and account switching on Ubuntu 24.04.5 under Xvfb. The test used Playwright's Electron launcher, which disables Chromium's sandbox by default on Linux. An ordinary desktop launch with the OS sandbox enabled still needs verification. Squario integration and the independent real-client trial are open. PowerSync remains the candidate under test.

## Use the package from a separate app

From Editferry, run `npm pack --workspace editferry --pack-destination /tmp`. In a separate web app, install the resulting tarball and `@powersync/web@2.7.2` alongside your existing Supabase JS client. The pilot package reads one task title from `editferry_tasks` using `id`, `title` and `title_version`. The integer revision advances once per accepted rename.

In a new Vite app, you can reproduce the example's dependency versions with these commands. Use your app's copy of React with `editferry/react` (React 18 or 19). React is an optional peer of the SDK. The PowerSync web build uses `react-native-web` to resolve its React Native imports.

```sh
npm pkg set type=module
npm install /tmp/editferry-0.0.1-alpha.0.tgz @powersync/web@2.7.2 @supabase/supabase-js@2.120.0
npm install react@19.2.0 react-dom@19.2.0 react-native-web@0.21.4
npm install --save-dev vite@7.3.8 vite-plugin-wasm@3.5.0
```

### Connect your own React screen

Give the hook your existing Supabase client, the route's task IDs and a PowerSync database factory. The hook opens the task for the signed-in account. On the web, import `webTaskPlatform` with the hook. In Expo, use the network library already in your app. With `import * as Network from 'expo-network'`, call `createNativeTaskPlatform(AppState, Network)`. With NetInfo, call `createNativeTaskPlatform(AppState, NetInfo)`. Import the helper from `editferry/react` and set up the platform, database factory and task operations outside the screen so they stay stable across renders. [Expo example](../examples/mobile/index.js)

```jsx
import React from 'react'
import { createTaskRpcOperations, taskSchema } from 'editferry'
import { useTaskEditor, webTaskPlatform } from 'editferry/react'
import { PowerSyncDatabase } from '@powersync/web'
import { supabase, supabaseUrl, powerSyncUrl } from './backend.js'
import { SignIn, RenameForm } from './components.jsx'

const operations = createTaskRpcOperations()
const open = (dbFilename) => new PowerSyncDatabase({
  schema: taskSchema,
  database: { dbFilename, enableMultiTabs: false },
})

export function RepairTask({ workspace, task }) {
  const { session, row, editor, refresh } = useTaskEditor({
    client: supabase,
    selectTask: () => ({ project: supabaseUrl, workspace, task }),
    endpoint: powerSyncUrl, open, platform: webTaskPlatform, operations, windowMs: 15 * 60_000,
  })
  if (session === undefined) return <p>Opening account…</p>
  if (!session) return <SignIn client={supabase} />
  return (
    <>
      <p role="status">{row.access === 'open' ? row.status : row.access}</p>
      {editor && row.access === 'open' && row.status !== 'loading' && (
        <RenameForm key={editor.key} row={row} onSave={editor.save} />
      )}
      <button onClick={refresh}>Check again</button>
    </>
  )
}
```

In your form, keep the `row.version` seen when editing begins and pass it with the proposed title to `onSave`. Disable saving while the status is `pending` or `paused`, while `waitingForServer` is true, or when `editing` is set to a value other than `enabled`. Render your own messages and controls for conflicts, server rejection, `editor.retry()` and `editor.discard()`. Route a local sign-out button through the hook's `signOut()` to hide the editor immediately. Return `null` from `selectTask` while a mounted screen is offscreen, or unmount the screen. [Pilot UI](../examples/shared/PilotApp.jsx) · [Typed hook interface](../packages/editferry/react.d.ts)

The pilot server accepts titles up to 200 Unicode code points, which is also the default. If your server accepts 500, pass `maxTitleLength: 500` to `useTaskEditor` or `TaskSession`. On save, Editferry trims surrounding whitespace and counts the remaining code points, so 🚲 counts as one. If you lower the limit while an edit is pending, the user can review, revise or discard the original title.

The hook checks access before reading on open, foreground and reconnect, and closes the previous handle when the login or selected task changes. Your app still owns login, navigation, UI, local storage selection, offline window, download policy and business writes. Apps using the low-level `TaskSession` can still construct it directly with `databaseName(scope)` and `isCurrent`, subscribe via `onSnapshotChange`, and close it on scope change.

`createTaskRpcOperations()` connects the supplied Supabase client to the two functions in the pilot migration. If your functions have different names and follow the same contract, pass `{ access: 'can_read_my_task', rename: 'rename_my_task' }` to the helper. For other argument names, an Edge Function, or a different response format, supply your own two callbacks. The server still checks permissions, tracks the revision and remembers each accepted edit. [Function arguments and results](offline-operations.md#pilot-adapter) · [Edge example](../examples/shared/workflow.js)

Add the packed SDK's Vite integration to your existing `plugins` array. The [example Vite configuration](../examples/web/vite.config.js) uses the same setup.

```js
import { defineConfig } from 'vite'
import wasm from 'vite-plugin-wasm'
import { editferryWeb } from 'editferry/vite'

export default defineConfig({
  plugins: [editferryWeb({ wasm, offline: { entry: 'index.html' } })],
})
```

Run `vite build` and serve the output from localhost or HTTPS at the Vite `base`, such as `/` or `/repairs/`. A relative base (`./`) works when you open the entry at its deployed path. The selected HTML entry registers `sw.js`, which precaches that page, its bundled dependencies and the build's compiled workers and their dependencies, including SQLite WASM. Open the deployed app online and wait until `navigator.serviceWorker.controller` is set before closing the browser and reopening the same entry offline. Use a distinct base path for each app sharing an origin.

List any extra public shell files explicitly, for example `offline: { entry: 'index.html', publicAssets: ['icons/app.svg'] }` for `public/icons/app.svg`. Keep those files and the entry static and public. Auth, APIs and task records continue through your app's existing network and database paths. If you already manage a service worker, use `editferryWeb({ wasm })` for the worker build settings and keep managing your own offline shell.

The package exports `verifyRenameContract` from `editferry/testing` for Node tests. Pass your app's `client`, `scope`, `operations`, an `unassigned: { client, actor }` test account, a distinct valid `title`, and `readServerTitle()` returning `{ title, version }`. It renames the disposable fixture through your authorized operation and checks isolation, concurrent duplicate deliveries, replay after commit and stale-revision conflicts. See its use in the [live test](../tests/live/run.js).

The same test module exports two more checks for your own app:

- `verifyDownloadScope` compares every row and field actually sent to a device with the list you allow. Supply an assigned user, an unassigned user, and a request for the wrong workspace. Rename the task, revoke access, and restore access. At each step, check every `PUT` in a fresh stream through its first complete checkpoint. The final SQLite row can conceal an earlier title delivered in the same stream.
- `verifyOfflineRename` drives your app through an offline save, full restart, and a reconnect with a lost reply. Supply callbacks that operate your real screens, read the disposable server row and count accepted edits. The check confirms the server stayed unchanged while offline and the other device saw exactly one rename on reconnect. Use `beforeReconnect` to check your own expiry and workspace rules.

To match the change on the device to the one on the server, pass `operationTrace` to `verifyOfflineRename`. Its `readPendingId()` callback returns the pending operation ID from the device, available in the editor’s sync status. Its `hasSyncedReceipt(id)` callback checks the test database for an accepted receipt for that ID and the original account. The test compares the ID before and after restart, then checks that its receipt appears only after reconnect. Keep the receipt lookup in your server-side test harness.

```ts
await verifyOfflineRename({
  ...fixture,
  operationTrace: {
    async readPendingId() {
      const status = await readDeviceStatus() // Read editor.syncStatus() on the test device.
      return status.access === 'open' ? status.operationId : null
    },
    hasSyncedReceipt: id => testServer.hasSyncedReceipt(originalActor, id),
  },
})
```

[Typed fixture interfaces](../packages/editferry/testing.d.ts) · [Complete two-device example](../tests/live/run.js)

## Test the packed release

Run `npm run test:local` to pack the SDK, remove the workspace copy from a temporary checkout and run the SQL, storage recovery and two-client tests against the tarball. The storage tests reopen a database made by the original alpha, interrupt an upgrade and run the device out of space. To check a specific revision, run `npm run test:local -- <commit-or-tag>`. You can reuse installed tools by setting the executable paths listed above. Add `EDITFERRY_RENAME_TRANSPORT=edge` to exercise the Edge Function with Deno. Add `EDITFERRY_TEST_DESKTOP=1` on a Linux desktop to include the packaged app. [Storage test details](pilot-persistence.md)

The reminder tests cover the case where a scheduled job changes the same field, a retry after the provider accepted a request, and a missed webhook. The standalone scheduler test also runs the actual clock. [Server examples and test instructions](../examples/server/README.md)

## Separate-app trial

A second coding agent installed the packed alpha into a fresh bike-repair web app. With the local test binaries available, the trial took about two minutes to the first offline save. The adopter wrote 63 lines of adapter code and 24 lines of build and offline-shell wiring, plus its own UI. It consulted the source for the screen lifecycle, RPC shape and worker setup. The separate-app instructions above incorporate those findings.

After a full offline Chromium relaunch the repair label was pending, with zero receipts and revision 1 on the server. After a dropped acknowledgement the second profile showed the new label, with one receipt and revision 2. This run reused the pilot migration and PowerSync rules. Adoption against a real client's existing schema, permissions and operations remains a separate milestone.
