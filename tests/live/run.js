// Every run uses a fresh loopback backend and separate client storage.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import EmbeddedPostgres from 'embedded-postgres'
import { chromium } from 'playwright-core'
import { createClient } from '@supabase/supabase-js'
import { verifyDownloadScope, verifyOfflineRename, verifyRenameContract } from 'editferry/testing'
import { edgeOperations, operations, pilot } from '../../examples/shared/workflow.js'
import { checkEdgeRename, startRenameEdge } from './edge-rename.js'
import { startReminderEdge } from './reminder-edge.js'
import { reminderScenarios } from './reminder-scenarios.js'
import { runMobileAccess } from './mobile/access.js'
import { mobileTarget } from './mobile/native.js'
import { checkMobileSessionStorage } from './mobile/session-storage.js'
import { createShellDeployment, shellUpdateScenario } from './shell-update.js'
import { ready } from './ready.js'
import { priorPilot, upgradeScenario, waitForActiveConfig } from './upgrade.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const [, , mode, platform, device] = process.argv
const mobile = mode === '--mobile'
const mobileBrowser = mode === '--mobile-browser' && process.argv.length === 3
const fullOutage = mode === '--mobile-outage'
const mobileRenewal = (mode === '--mobile-renewal' || fullOutage) && process.argv.length === 3
const upgrade = mode === '--upgrade' && process.argv.length === 3 ? priorPilot(root, process.env.EDITFERRY_UPGRADE_FROM) : null
const taskScale = mode === '--task-scale' && process.argv.length === 3
const shellUpdate = mode === '--shell-update' && process.argv.length === 3
if (mode && !shellUpdate && !upgrade && !mobileBrowser && !mobileRenewal && !taskScale && (!mobile || !['android', 'ios'].includes(platform) || !device || process.argv.length !== 5)) {
  throw new Error('Usage: node tests/live/run.js [--shell-update | --upgrade | --task-scale | --mobile-browser | --mobile-renewal | --mobile-outage | --mobile android|ios <device or simulator ID>]')
}
if ((mobile || mobileBrowser || mobileRenewal || taskScale || shellUpdate) && (process.env.EDITFERRY_TEST_DESKTOP === '1' || process.env.EDITFERRY_RENAME_TRANSPORT === 'edge')) {
  throw new Error('This scenario uses the RPC transport. Run desktop and Edge checks separately.')
}
const mobileTools = path.join(root, 'tests/live/.mobile-tools')
const dir = await mkdtemp(path.join(tmpdir(), 'editferry-test-'))
const webBase = shellUpdate ? '/app/' : '/'
const deployment = shellUpdate ? createShellDeployment(dir) : null
const children = []
const browsers = new Set()
const host = '127.0.0.1'
const useEdge = process.env.EDITFERRY_RENAME_TRANSPORT === 'edge'
const renamePath = useEdge ? '/functions/v1/editferry-rename-task' : '/rest/v1/rpc/editferry_rename_task'
const jwtLifetime = mobileRenewal ? 150 : 3600
async function freePort() {
  const socket = createServer()
  socket.listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise((resolve) => socket.close(resolve))
  return port
}

const [pgPort, authPort, restPort, syncPort, webPort] = await Promise.all(Array.from({ length: 5 }, freePort))
const origin = 'http://' + host + ':' + webPort
const syncOrigin = 'http://' + host + ':' + syncPort
const syncConfigPath = path.join(dir, 'sync-config.yaml')
const syncConfig = () => readFile(path.join(root, 'powersync/sync-config.yaml'), 'utf8')
const publicKey = 'editferry-loopback-test' // The fixture gateway only routes HTTP; downstream services verify JWTs.
const password = randomBytes(32).toString('hex')
const pgUri = 'postgresql://postgres:' + password + '@' + host + ':' + pgPort
const postgres = new EmbeddedPostgres({
  databaseDir: path.join(dir, 'database'),
  port: pgPort,
  user: 'postgres',
  password,
  persistent: false,
  onLog() {},
  onError() {},
  postgresFlags: ['-c', 'wal_level=logical', '-c', 'listen_addresses=127.0.0.1', '-k', dir],
})
let sql, gateway, edgePort, desktopExecutable, reminderEdge, powerSync
function child(bin, args, env, cwd = dir) {
  const proc = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(proc)
  for (const stream of [proc.stdout, proc.stderr])
    stream.on('data', (chunk) => {
      const diagnostic = chunk
        .toString()
        .match(
          /(?:permission denied for (?:schema|table|database) [a-z_]+|relation [\"a-z_.]+ does not exist|extension [\"a-z_]+ is not available|schema [\"a-z_]+ does not exist|SQLSTATE [A-Z0-9]{5}|PSYNC_[A-Z0-9_]+|\b(?:EADDRINUSE|ENOSPC|ENOMEM)\b)/i,
        )
      if (diagnostic) proc.diagnostic = diagnostic[0]
    })
  proc.on('error', () => {})
  return proc
}
async function stopChild(proc) {
  if (proc.exitCode !== null || proc.signalCode || !proc.pid) return
  const exited = once(proc, 'exit')
  const force = setTimeout(() => proc.kill('SIGKILL'), 4000)
  proc.kill()
  try {
    await exited
  } finally {
    clearTimeout(force)
  }
}

let dropAck = false
let dropped = false
let renameRequests = 0
const uploads = []
async function serve(req, res) {
  const url = new URL(req.url, origin)
  if (deployment?.intercept(url.pathname, res)) return
  const routes = [
    ['/auth/v1', authPort],
    ['/rest/v1', restPort],
    ['/powersync', syncPort],
  ]
  if (edgePort) {
    const target = url.pathname === '/functions/v1/editferry-reminder-webhook' ? reminderEdge?.port : edgePort
    if (target) routes.push(['/functions/v1', target])
  }
  for (const [prefix, port] of routes) {
    if (!url.pathname.startsWith(prefix + '/')) continue
    // The packaged app has its own origin. Allow it on this disposable gateway.
    const fromDesktop = desktopExecutable && req.headers.origin === 'editferry://app'
    if (fromDesktop && req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': 'editferry://app',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '',
        Vary: 'Origin, Access-Control-Request-Headers',
      })
      res.end()
      return
    }
    if (url.pathname === renamePath && req.method === 'POST') renameRequests++
    const upstream = request(
      {
        host,
        port,
        path: url.pathname.slice(prefix.length) + url.search,
        method: req.method,
        headers: req.headers,
      },
      (response) => {
        if (url.pathname === renamePath && response.statusCode === 200) {
          uploads.push(response.statusCode)
          if (dropAck) {
            dropAck = false
            dropped = true
            response.resume()
            // A browser can retry a connection closed before headers on its own.
            // An incomplete JSON response leaves this retry to the SDK.
            if (fromDesktop) res.setHeader('Access-Control-Allow-Origin', 'editferry://app')
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': 2 })
            res.write('{', () => res.destroy())
            return
          }
        }
        const headers = { ...response.headers }
        if (fromDesktop) headers['access-control-allow-origin'] = 'editferry://app'
        res.writeHead(response.statusCode, headers)
        // A PowerSync restart can cut an established stream after its headers arrive.
        response.on('error', () => res.destroy())
        response.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
    return
  }
  const directory = deployment?.directory ?? path.join(dir, 'web')
  const file = path.resolve(directory, url.pathname.slice(webBase.length) || 'index.html')
  if (!url.pathname.startsWith(webBase) || !file.startsWith(directory + path.sep)) {
    res.writeHead(404).end()
    return
  }
  try {
    const body = await readFile(file)
    const type = { '.js': 'application/javascript', '.html': 'text/html', '.wasm': 'application/wasm' }[
      path.extname(file)
    ]
    res.writeHead(200, { 'content-type': type || 'application/octet-stream' }).end(body)
  } catch {
    res.writeHead(404).end()
  }
}

async function applyMigrations(alreadyApplied = new Map()) {
  const migrations = path.join(root, 'supabase/migrations')
  for (const file of (await readdir(migrations)).sort()) {
    if (!alreadyApplied.has(file)) await sql.query(await readFile(path.join(migrations, file), 'utf8'))
  }
}

async function startPowerSync() {
  powerSync = child(
    process.execPath,
    [
      '--import', path.join(root, 'tests/live/loopback.js'),
      path.join(root, 'tests/live/node_modules/@powersync/service-image/lib/entry.js'),
      'start',
      '-c',
      path.join(dir, 'service.yaml'),
    ],
    {
      PS_SOURCE_URI: pgUri.replace('postgres:', 'pilot_replication:') + '/postgres',
      PS_STORAGE_URI: pgUri.replace('postgres:', 'pilot_storage:') + '/buckets',
      PS_DATABASE_SSLMODE: 'disable',
      PS_SUPABASE_JWKS_URI: 'http://' + host + ':' + authPort + '/.well-known/jwks.json',
      ...(upgrade && { PS_TEST_API_TOKEN: upgrade.token }),
    },
  )
  await ready('PowerSync', syncOrigin + '/probes/readiness', powerSync, undefined, 120_000)
}

async function upgradePowerSync() {
  const updatedRules = await syncConfig()
  assert.notEqual(updatedRules, upgrade.rules, 'The pilot must deploy a different sync config')
  await applyMigrations(upgrade.migrations)
  await writeFile(syncConfigPath, updatedRules)
  const started = performance.now()
  await stopChild(powerSync)
  const unavailable = await fetch(origin + '/powersync/probes/readiness', { signal: AbortSignal.timeout(3000) })
  await unavailable.body?.cancel()
  assert.equal(unavailable.status, 502)
  await startPowerSync()
  await waitForActiveConfig(syncOrigin, upgrade.token, updatedRules)
  console.log(`PASS PowerSync restarted and activated the new rules in ${Math.round(performance.now() - started)} ms`)
}

async function setup() {
  const authBin = process.env.EDITFERRY_AUTH_BIN || (mobile ? path.join(mobileTools, 'auth') : 'auth')
  const restBin = process.env.EDITFERRY_POSTGREST_BIN || (mobile ? path.join(mobileTools, 'postgrest') : 'postgrest')
  await postgres.initialise()
  await postgres.start()
  sql = postgres.getPgClient()
  await sql.connect()
  await sql.query(`CREATE ROLE pilot_storage LOGIN PASSWORD '${password}'`)
  await sql.query('CREATE DATABASE buckets OWNER pilot_storage')
  await sql.query(`CREATE ROLE pilot_replication LOGIN REPLICATION BYPASSRLS PASSWORD '${password}'`)
  await sql.query(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN;
    CREATE ROLE authenticator LOGIN PASSWORD '${password}';
    GRANT authenticated, anon, service_role TO authenticator;
    CREATE ROLE supabase_auth_admin LOGIN PASSWORD '${password}';
    CREATE SCHEMA auth AUTHORIZATION supabase_auth_admin;
    GRANT CREATE ON DATABASE postgres TO supabase_auth_admin;
    ALTER ROLE supabase_auth_admin SET search_path = auth,public;
  `)
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const kid = randomUUID()
  const signing = {
    ...keys.privateKey.export({ format: 'jwk' }),
    kid,
    alg: 'ES256',
    use: 'sig',
    key_ops: ['sign', 'verify'],
  }
  const pub = { ...keys.publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' }
  const auth = child(authBin, [], {
    GOTRUE_API_HOST: host,
    GOTRUE_API_PORT: authPort,
    API_EXTERNAL_URL: origin + '/auth/v1',
    DB_NAMESPACE: 'auth',
    GOTRUE_DB_NAMESPACE: 'auth',
    GOTRUE_SITE_URL: origin,
    GOTRUE_DB_DRIVER: 'postgres',
    GOTRUE_DB_DATABASE_URL: pgUri.replace('postgres:', 'supabase_auth_admin:') + '/postgres',
    GOTRUE_JWT_SECRET: randomBytes(48).toString('hex'),
    GOTRUE_JWT_KEYS: JSON.stringify([signing]),
    GOTRUE_JWT_KEY_ID: kid,
    GOTRUE_JWT_AUD: 'authenticated',
    GOTRUE_JWT_EXP: String(jwtLifetime),
    GOTRUE_JWT_DEFAULT_GROUP_NAME: 'authenticated',
    GOTRUE_EXTERNAL_EMAIL_ENABLED: 'true',
    GOTRUE_MAILER_AUTOCONFIRM: 'true',
    GOTRUE_DISABLE_SIGNUP: 'false',
  })
  await ready('Supabase Auth', 'http://' + host + ':' + authPort + '/health', auth)
  await sql.query(`CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid STABLE LANGUAGE sql AS
    $$ SELECT (nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO authenticated;`)
  if (upgrade) {
    for (const migration of upgrade.migrations.values()) await sql.query(migration)
  } else {
    await applyMigrations()
  }
  await sql.query(
    'CREATE PUBLICATION powersync FOR TABLE public.editferry_tasks, public.editferry_task_grants',
  )
  await sql.query('GRANT USAGE ON SCHEMA public TO pilot_replication')
  await sql.query('GRANT SELECT ON public.editferry_tasks, public.editferry_task_grants TO pilot_replication')
  const rest = child(restBin, [], {
    PGRST_DB_URI: pgUri.replace('postgres:', 'authenticator:') + '/postgres',
    PGRST_DB_ANON_ROLE: 'anon',
    PGRST_DB_SCHEMAS: 'public',
    PGRST_SERVER_HOST: host,
    PGRST_SERVER_PORT: restPort,
    PGRST_JWT_SECRET: JSON.stringify({ keys: [pub] }),
  })
  await ready('PostgREST', 'http://' + host + ':' + restPort + '/', rest)
  if (useEdge) edgePort = await startRenameEdge({ root, freePort, child, ready, origin, publicKey })
  await writeFile(syncConfigPath, upgrade?.rules ?? await syncConfig())
  const config = (await readFile(path.join(root, 'powersync/service.yaml'), 'utf8')).replace(
    'port: 8080',
    'port: ' + syncPort,
  )
  await writeFile(
    path.join(dir, 'service.yaml'),
    config + '\ntelemetry:\n  disable_telemetry_sharing: true\n' +
      (upgrade ? '\napi:\n  tokens:\n    - !env PS_TEST_API_TOKEN\n' : ''),
  )
  await mkdir(path.join(dir, '.probes'))
  await startPowerSync()
  if (upgrade) await waitForActiveConfig(syncOrigin, upgrade.token, upgrade.rules)
  const progress = taskScale ? console.error : console.log
  progress('PowerSync is ready. Building the test clients.')
  const web = path.join(root, mobileRenewal ? 'tests/live/mobile/renewal' : 'examples/web')
  const webConfig = mobileRenewal || taskScale ? 'examples/web/vite.config.js' : 'tests/live/web-config.js'
  for (const release of shellUpdate ? ['release-a', 'release-b'] : ['web']) {
    const build = child(
      process.execPath,
      [
        path.join(root, 'node_modules/vite/bin/vite.js'), 'build',
        '--config', path.join(root, webConfig),
        '--outDir', path.join(dir, release),
        ...(shellUpdate ? ['--base', webBase, '--assetsDir', release] : []),
      ],
      {
        VITE_SUPABASE_URL: origin,
        VITE_SUPABASE_PUBLISHABLE_KEY: publicKey,
        VITE_POWERSYNC_URL: origin + '/powersync',
        VITE_EDITFERRY_RENAME_TRANSPORT: useEdge ? 'edge' : 'rpc',
      },
      web,
    )
    assert.equal((await once(build, 'exit'))[0], 0)
  }
  if (process.env.EDITFERRY_TEST_DESKTOP === '1') {
    const { packageLinux } = await import('../../examples/desktop/package-app.js')
    desktopExecutable = await packageLinux(path.join(dir, 'web'), path.join(dir, 'installed'))
  }
  gateway = createServer((req, res) => void serve(req, res))
  gateway.listen(webPort, host)
  await once(gateway, 'listening')
  if (useEdge) reminderEdge = await startReminderEdge({ root, freePort, ready, child, origin, privateKey: keys.privateKey, kid })
}

async function account() {
  const client = createClient(origin, publicKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const email = randomUUID() + '@example.test'
  const pass = randomBytes(30).toString('hex')
  const { data, error } = await client.auth.signUp({ email, password: pass })
  if (error || !data.session) throw new Error('Could not provision local test account.')
  return { email, pass, id: data.user.id, token: data.session.access_token, session: data.session }
}

async function browser(profile, offline = false, beforeLoad) {
  if (desktopExecutable && profile === 'device-a') {
    const { desktopClient } = await import('./desktop.js')
    const device = await desktopClient(desktopExecutable, path.join(dir, profile), offline)
    browsers.add(device.context)
    return device
  }
  const context = await chromium.launchPersistentContext(path.join(dir, profile), {
    executablePath: process.env.EDITFERRY_CHROMIUM || undefined,
    headless: true,
    offline,
    ...(mobileRenewal && { serviceWorkers: 'block' }),
  })
  browsers.add(context)
  const page = await context.newPage()
  page.setDefaultTimeout(25000)
  await beforeLoad?.(context, page)
  await page.goto(origin + webBase)
  return { context, page }
}
async function closeBrowser(context) {
  await context.close()
  browsers.delete(context)
}
async function login(page, who) {
  await page.getByLabel('Email', { exact: true }).fill(who.email)
  await page.getByLabel('Password', { exact: true }).fill(who.pass)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}
const see = (page, value) => page.getByText(value, { exact: true }).waitFor()
async function rename(page, title) {
  await page.getByLabel('Task title', { exact: true }).fill(title)
  await page.getByRole('button', { name: 'Save title' }).click()
}

// Inspect the completed download independently of the screen and local schema.
async function downloadedRows(who, workspace, task = pilot.task) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(origin + '/powersync/sync/stream', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: 'Token ' + who.token,
        accept: 'application/x-ndjson',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        parameters: { workspace, task },
        raw_data: true,
        streams: { include_defaults: true, subscriptions: [] },
      }),
    })
    if (!response.ok) {
      const body = await response.text()
      const code = body.match(/\bPSYNC_[A-Z0-9_]+\b/)?.[0]
      throw new Error(`PowerSync download returned HTTP ${response.status}${code ? ` (${code})` : ''}`)
    }
    const rows = []
    let buffer = ''
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        const part = JSON.parse(line)
        for (const entry of part.data?.data ?? []) {
          if (entry.op === 'PUT')
            rows.push({ id: entry.object_id, table: entry.object_type, fields: JSON.parse(entry.data) })
        }
        if (part.checkpoint_complete) return rows
      }
    }
    throw new Error('Download ended before the checkpoint.')
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

function titleRows(title, version) {
  return [{ id: pilot.task, table: 'editferry_tasks', fields: { id: pilot.task, title, title_version: version } }]
}

async function expectTitleDownload(who, title, version) {
  assert.deepEqual(await downloadedRows(who, pilot.workspace), titleRows(title, version))
}

async function expectLocalTitle(page, title, version) {
  await see(page, title)
  await see(page, 'Synced')
  const expected = { id: pilot.task, title, title_version: version }
  // The screen can show the acknowledged edit before PowerSync applies its PUT.
  const deadline = performance.now() + 25000
  let rows = await page.evaluate(() => window.readTaskRows())
  while (rows[0]?.title_version !== version && performance.now() < deadline) {
    await delay(100)
    rows = await page.evaluate(() => window.readTaskRows())
  }
  assert.deepEqual(rows, [expected])
}

async function seedTask(user) {
  await sql.query(
    'INSERT INTO public.editferry_tasks(id,workspace_id,title,private_notes) VALUES($1,$2,$3,$4)',
    [pilot.task, pilot.workspace, 'First title', randomUUID()],
  )
  await grantTask(user)
}

async function grantTask(user, { rename = true } = {}) {
  await sql.query(
    'INSERT INTO public.editferry_task_grants(task_id,workspace_id,user_id,read_title,rename_title) VALUES($1,$2,$3,true,$4)',
    [pilot.task, pilot.workspace, user.id, rename],
  )
}

async function revokeTask(user) {
  await sql.query(
    'DELETE FROM public.editferry_task_grants WHERE task_id=$1 AND workspace_id=$2 AND user_id=$3',
    [pilot.task, pilot.workspace, user.id],
  )
}

async function taskState() {
  const { rows } = await sql.query(
    `select title, title_version,
      (select count(*)::int from editferry_private.rename_receipts) as receipts
     from public.editferry_tasks where id = $1`,
    [pilot.task],
  )
  return rows[0]
}

async function scenarios() {
  await checkMobileSessionStorage({ origin, publicKey })
  const user = await account()
  const other = await account()
  const colleague = await account()
  await seedTask(user)
  let phone = await browser('device-a')
  const desktop = await browser('device-b')
  await Promise.all([login(phone.page, user), login(desktop.page, user)])
  await Promise.all([see(phone.page, 'First title'), see(desktop.page, 'First title')])
  await verifyDownloadScope({
    download: ({ viewer, workspace }) => downloadedRows(viewer, workspace),
    allowed: { viewer: user, workspace: pilot.workspace },
    wrongWorkspace: { viewer: user, workspace: randomUUID() },
    unassigned: { viewer: other, workspace: pilot.workspace },
    expectedRows: titleRows('First title', 1),
  })
  console.log('PASS field projection, workspace and account filtering in the actual download')

  async function changeWorkspace(id) {
    await phone.page.getByRole('button', { name: 'Change workspace or task' }).click()
    await phone.page.getByLabel('workspace ID').fill(id)
    await phone.page.getByRole('button', { name: 'Open task' }).click()
  }
  async function checkWorkspaceAndExpiry() {
    await changeWorkspace(randomUUID())
    await see(phone.page, 'Reconnect to verify this device before opening the task.')
    assert.equal(await phone.page.getByText('Saved offline', { exact: true }).count(), 0)
    await changeWorkspace(pilot.workspace)
    await see(phone.page, 'Saved on this device')
    console.log('PASS offline workspace switch with a queued edit')

    await phone.page.clock.install()
    await phone.page.clock.fastForward(pilot.windowMs + 1000)
    await see(phone.page, 'Reconnect to verify this device before opening the task.')
    assert.equal(await phone.page.getByText('Saved offline', { exact: true }).count(), 0)
    console.log('PASS offline lease expiry with a queued edit')
  }
  await verifyOfflineRename({
    title: 'Saved offline',
    async saveOffline(title) {
      await phone.page.waitForFunction(() => location.protocol === 'editferry:' || navigator.serviceWorker.controller)
      await phone.context.setOffline(true)
      await rename(phone.page, title)
    },
    async restartOffline() {
      await phone.context.close()
      browsers.delete(phone.context)
      phone = await browser('device-a', true)
    },
    async expectPending(title) {
      await see(phone.page, title)
      await see(phone.page, 'Saved on this device')
    },
    beforeReconnect: checkWorkspaceAndExpiry,
    async reconnectWithLostReply() {
      dropAck = true
      await phone.context.setOffline(false)
    },
    async expectSynced(title) {
      await see(phone.page, 'Synced')
      await see(phone.page, title)
    },
    expectPeerTitle: (title) => see(desktop.page, title),
    async readDelivery() {
      await phone.page.getByRole('button', { name: 'Show sync details' }).click()
      await see(phone.page, 'Upload attempts · 2')
      await phone.page.getByRole('button', { name: 'Hide sync details' }).click()
      return { lostReply: dropped, attempts: uploads.length }
    },
    operationTrace: {
      async readPendingId() {
        await phone.page.getByRole('button', { name: 'Show sync details' }).click()
        const trace = await phone.page.getByText(/^Operation ID · [a-f\d-]{36}$/i).innerText()
        await phone.page.getByRole('button', { name: 'Hide sync details' }).click()
        return trace.split(' · ')[1]
      },
      async hasSyncedReceipt(id) {
        const { rows } = await sql.query(
          `SELECT EXISTS (
             SELECT 1 FROM editferry_private.rename_receipts
             WHERE actor=$1 AND operation=$2 AND result->>'status'='synced'
           ) AS accepted`,
          [user.id, id],
        )
        return rows[0].accepted
      },
    },
    async readServer() {
      const result = await sql.query(
        `select title, title_version as version,
         (select count(*)::int from editferry_private.rename_receipts where actor = $2) as receipts
         from public.editferry_tasks where id = $1`,
        [pilot.task, user.id],
      )
      return result.rows[0]
    },
  })
  console.log(desktopExecutable ? 'PASS installed Linux desktop process restart offline' : 'PASS offline browser process restart')
  console.log('PASS reconnect, lost acknowledgement and second-device delivery')

  // The next offline edit starts from the revision downloaded by this device.
  await expectLocalTitle(phone.page, 'Saved offline', 2)
  await phone.context.setOffline(true)
  await rename(phone.page, 'Phone proposal')
  await see(phone.page, 'Saved on this device')
  await grantTask(colleague)
  await desktop.page.getByRole('button', { name: 'Sign out' }).click()
  await login(desktop.page, colleague)
  await expectLocalTitle(desktop.page, 'Saved offline', 2)
  await expectTitleDownload(colleague, 'Saved offline', 2)
  await rename(desktop.page, 'Desktop edit')
  await expectLocalTitle(desktop.page, 'Desktop edit', 3)
  await expectTitleDownload(user, 'Desktop edit', 3)
  await phone.context.setOffline(false)
  await see(phone.page, 'Needs attention')
  await see(phone.page, 'Current server title · Desktop edit')
  await phone.page.getByRole('button', { name: 'Use server title' }).click()
  await expectLocalTitle(phone.page, 'Desktop edit', 3)
  console.log('PASS concurrent title conflict and resolution')

  await phone.context.setOffline(true)
  await rename(phone.page, 'Private pending title')
  await see(phone.page, 'Saved on this device')
  // Block the original session's write path while switching users.
  await sql.query('UPDATE public.editferry_task_grants SET rename_title=false WHERE user_id=$1', [user.id])
  await phone.page.getByRole('button', { name: 'Sign out' }).click()
  await phone.context.setOffline(false)
  await login(phone.page, other)
  await see(phone.page, 'Access removed. Local task data and any pending edit are discarded.')
  assert.equal(await phone.page.getByText('Private pending title', { exact: true }).count(), 0)
  assert.equal(
    (
      await sql.query('select count(*)::int as n from editferry_private.rename_receipts where actor=$1', [
        other.id,
      ])
    ).rows[0].n,
    0,
  )
  console.log('PASS account isolation with a queued edit')
  await phone.page.getByRole('button', { name: 'Sign out' }).click()
  await login(phone.page, user)
  await see(phone.page, 'Needs attention')
  await see(phone.page, 'Private pending title')
  await phone.page.getByRole('button', { name: 'Use server title' }).click()
  await see(phone.page, 'Desktop edit')
  console.log('PASS server rejection after write permission change')

  await phone.context.setOffline(true)
  await rename(phone.page, 'Revoked edit')
  await see(phone.page, 'Saved on this device')
  await revokeTask(user)
  await phone.context.setOffline(false)
  await see(phone.page, 'Access removed. Local task data and any pending edit are discarded.')
  assert.equal(await phone.page.getByText('Revoked edit', { exact: true }).count(), 0)
  assert.deepEqual(await phone.page.evaluate(() => window.readTaskRows()), [])
  assert.equal((await sql.query('select title from public.editferry_tasks')).rows[0].title, 'Desktop edit')
  await rename(desktop.page, 'Title after revocation')
  await expectLocalTitle(desktop.page, 'Title after revocation', 4)
  // The other reader's SQLite row confirms replication advanced past the grant removal.
  assert.deepEqual(await downloadedRows(user, pilot.workspace), [])
  const uploadsBeforeRegrant = uploads.length
  await grantTask(user)
  await expectLocalTitle(phone.page, 'Title after revocation', 4)
  await expectTitleDownload(user, 'Title after revocation', 4)
  assert.equal(uploads.length, uploadsBeforeRegrant)
  console.log('PASS complete downloads and SQLite for new, renamed, revoked and restored readers')

  const sessionClient = (who) => createClient(origin, publicKey, { accessToken: async () => who.token })
  const client = sessionClient(user)
  await verifyRenameContract({
    client,
    scope: { project: origin, actor: user.id, task: pilot.task, workspace: pilot.workspace },
    unassigned: { client: sessionClient(other), actor: other.id },
    operations: useEdge ? edgeOperations : operations,
    title: 'Contract check',
    async readServerTitle() {
      const { data, error } = await client
        .from('editferry_tasks')
        .select('title, title_version')
        .eq('id', pilot.task)
        .single()
      if (error) throw new Error('Could not read the server title')
      return { title: data.title, version: data.title_version }
    },
  })
  console.log('PASS packaged adapter contract, including concurrent duplicate deliveries')
  await reminderScenarios({ reminderEdge, origin, sql, client, unassigned: sessionClient(other), ...pilot, user, phone, desktop, see, rename, expectTitleDownload })
}

async function mobileScenarios(target) {
  const { runMobileRestart } = await import('./mobile/restart.js')
  let offline = false
  const mobileGateway = createServer((req, res) => {
    if (offline) res.destroy()
    else void serve(req, res)
  })
  mobileGateway.listen(0, host)
  await once(mobileGateway, 'listening')
  try {
    const port = mobileGateway.address().port
    await runMobileRestart({
      root, dir, platform, target, mobileTools, port, publicKey,
      freePort, child, stopChild, ready, account, seedTask, taskState, login, see, mobileAccessFixture,
      observer: () => browser('device-b'),
      setOffline(value) {
        offline = value
        if (offline) mobileGateway.closeAllConnections()
      },
      loseFirstReply() {
        dropAck = true
      },
      assertRetried() {
        assert.ok(dropped && uploads.length >= 2, 'Expected a lost reply and a successful retry')
      },
    })
  } finally {
    mobileGateway.closeAllConnections()
    mobileGateway.close()
  }
}

async function mobileAccessFixture(owner, peerPage) {
  const peer = await account()
  await grantTask(peer, { rename: false })
  await login(peerPage, peer)
  return {
    taskState,
    async writeTitle(title) {
      // The server-side title trigger advances the revision for this direct write.
      await sql.query('UPDATE public.editferry_tasks SET title=$1 WHERE id=$2', [title, pilot.task])
    },
    expectPeerTitle: (title, version) => expectLocalTitle(peerPage, title, version),
    async conflictReceipts() {
      const { rows } = await sql.query(
        "SELECT result FROM editferry_private.rename_receipts WHERE actor=$1 AND result->>'status'='conflict'",
        [owner.id],
      )
      return rows.map(({ result }) => result)
    },
    countRenameRequests: () => renameRequests,
    revoke: () => revokeTask(owner),
    regrant: () => grantTask(owner),
  }
}

async function mobileBrowserScenarios() {
  const owner = await account()
  await seedTask(owner)
  const [first, peer] = await Promise.all([browser('device-a'), browser('device-b')])
  let phone = first
  await login(phone.page, owner)
  await phone.page.waitForFunction(() => navigator.serviceWorker.controller)

  const text = (label) => phone.page.getByText(label, { exact: true })
  const input = (label) => phone.page.getByLabel(label, { exact: true })
  const element = (label) => label === 'Task title' ? input(label) : text(label)
  await runMobileAccess({
    ...await mobileAccessFixture(owner, peer.page),
    ui: {
      see: (label, timeout) => element(label).waitFor({ timeout }),
      absent: async (label) => assert.equal(await element(label).count(), 0, `The browser still shows “${label}”.`),
      tap: (label) => phone.page.getByRole('button', { name: label, exact: true }).click(),
      fill: (label, value) => input(label).fill(value),
    },
    setOffline: (value) => phone.context.setOffline(value),
    async restartOffline() {
      await phone.context.close()
      browsers.delete(phone.context)
      phone = await browser('device-a', true)
    },
  })
}

try {
  const target = mobile ? await mobileTarget(platform, device) : null
  await setup()
  if (mobile) await mobileScenarios(target)
  else if (mobileBrowser) await mobileBrowserScenarios()
  else if (mobileRenewal) {
    const { runMobileRenewal } = await import('./mobile/renewal.js')
    await runMobileRenewal({
      account, seedTask, grantTask, browser, see, rename, taskState, expectLocalTitle,
      sql, pilot, jwtLifetime, renamePath, login, fullOutage,
      async revokeLogin(token) {
        const response = await fetch(origin + '/auth/v1/logout?scope=local', {
          method: 'POST', headers: { apikey: publicKey, authorization: 'Bearer ' + token },
        })
        assert.ok(response.ok, 'Local Auth should revoke the selected login.')
      },
      loseFirstReply() { dropAck = true },
      assertRetried() {
        assert.ok(dropped, 'The first successful upload response should be lost.')
        assert.equal(uploads.length, 2, 'The server should acknowledge the original delivery and one retry.')
      },
    })
  } else if (shellUpdate) {
    await shellUpdateScenario({
      origin, deployment, account, seedTask, browser, closeBrowser, login, rename, see,
      expectLocalTitle, taskState, sql, countRenameRequests: () => renameRequests,
    })
  } else if (upgrade) {
    await upgradeScenario({
      sql, pilot, account, seedTask, taskState, browser, login, rename, see, expectLocalTitle,
      downloadedRows, titleRows, upgradePowerSync, closeBrowser,
    })
  } else if (taskScale) {
    const { runTaskScale } = await import('../performance/task-scale.js')
    await runTaskScale({ account, browser, closeBrowser, downloadedRows, expectTitleDownload, rename,
      renamePath, seedTask, sql, taskState })
  } else await scenarios()
  if (useEdge) await checkEdgeRename({ origin, publicKey, sql, account })
} finally {
  await Promise.all([...browsers].map((browser) => browser.close()))
  gateway?.closeAllConnections()
  gateway?.close()
  await Promise.all(children.map(stopChild))
  if (sql) await sql.end()
  await postgres.stop()
  await rm(dir, { recursive: true, force: true })
}
