// Run from any directory. All services, browser profiles and production-mode builds are disposable.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { backend } from './backend.js'
import { observe, uploadStages } from './observe.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const web = path.resolve(here, '../../examples/web')
const desktop = process.argv.includes('--desktop')
const uploadProfile = process.argv.includes('--upload-profile')
assert.ok(!(desktop && uploadProfile), 'Choose either the desktop comparison or web upload profiling')
const chromiumSandbox = process.env.EDITFERRY_DESKTOP_NO_SANDBOX !== '1'
const desktopArgs = [
  '--ozone-platform=x11',
  '--force-device-scale-factor=1',
  '--disable-gpu',
  '--disable-background-networking',
]
const modes = uploadProfile ? ['engine-default', 'enabled'] : ['direct', 'enabled']
const pairs = 6
const renames = 4
const apiDelayMs = 100
const viewport = { width: 1280, height: 800 }
const firstTitle = 'Review task brief'
const dir = await mkdtemp(path.join(os.tmpdir(), 'editferry-perf-'))
const cleanup = [() => rm(dir, { recursive: true, force: true })]

async function buildClient(mode, origin) {
  const outDir = path.join(dir, mode)
  const direct = path.join(here, 'direct.js')
  const alias = []
  if (mode === 'direct') {
    alias.push({ find: /^editferry$/, replacement: direct }, { find: '@powersync/web', replacement: direct })
  }
  if (uploadProfile) alias.push({ find: /^editferry$/, replacement: path.join(here, 'profile-session.js') })
  await build({
    root: web,
    configFile: path.join(web, 'vite.config.js'),
    envFile: false,
    logLevel: 'error',
    plugins: desktop ? [{
      name: 'editferry:desktop-benchmark',
      transform(source, id) {
        if (id !== path.join(web, 'main.jsx')) return
        // The packaged window navigates before Playwright can install a page init script.
        // Seed the first session from memory over loopback. A restarted profile uses its saved session.
        return `
          import { observe } from ${JSON.stringify(path.join(here, 'observe.js'))}
          observe({ firstTitle: ${JSON.stringify(firstTitle)} })
          if (!localStorage.getItem('sb-127-auth-token')) {
            const response = await fetch(${JSON.stringify(origin + '/benchmark-session')})
            if (!response.ok) throw Error('Could not load the loopback benchmark session')
            localStorage.setItem('sb-127-auth-token', await response.text())
          }
          ${source}
        `
      },
    }] : [],
    resolve: { alias },
    define: {
      'import.meta.env.USE_ENGINE_DEFAULT': mode === 'engine-default',
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(origin),
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('loopback-fixture'),
      'import.meta.env.VITE_POWERSYNC_URL': JSON.stringify(origin + '/powersync'),
      'import.meta.env.VITE_EDITFERRY_RENAME_TRANSPORT': JSON.stringify('rpc'),
    },
    build: { outDir, emptyOutDir: true },
  })
  if (desktop) {
    const { packageLinux } = await import('../../examples/desktop/package-app.js')
    return packageLinux(outDir, path.join(dir, 'installed', mode), { quiet: true })
  }
}

async function startGateway({ restPort, syncPort, session }) {
  let mode = 'direct'
  const requests = []
  const routes = [
    ['/rest/v1', restPort],
    ['/powersync', syncPort],
  ]
  async function serve(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    const desktopOrigin = 'editferry://app'
    const fromDesktop = desktop && req.headers.origin === desktopOrigin
    const cors = fromDesktop ? {
      'access-control-allow-origin': desktopOrigin,
      'timing-allow-origin': desktopOrigin,
    } : {}
    if (desktop && url.pathname === '/benchmark-session') {
      if (!fromDesktop || req.method !== 'GET') return res.writeHead(404).end()
      return res.writeHead(200, { ...cors, 'cache-control': 'no-store' }).end(JSON.stringify(session))
    }
    const route = routes.find(([prefix]) => url.pathname.startsWith(prefix + '/'))
    if (route) {
      if (fromDesktop && req.method === 'OPTIONS') {
        return res.writeHead(204, {
          ...cors,
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': req.headers['access-control-request-headers'] || '',
          vary: 'Origin, Access-Control-Request-Headers',
        }).end()
      }
      if (uploadProfile) requests.push(url.pathname)
      // Model a fixed request transit time, including stream establishment, just once per request.
      await delay(apiDelayMs)
      if (res.destroyed) return
      const [prefix, port] = route
      const forward = request(
        {
          host: '127.0.0.1',
          port,
          path: url.pathname.slice(prefix.length) + url.search,
          method: req.method,
          headers: req.headers,
        },
        (response) => {
          res.writeHead(response.statusCode, { ...response.headers, ...cors })
          response.pipe(res)
        },
      )
      forward.on('error', () => res.destroy())
      res.on('close', () => forward.destroy())
      req.pipe(forward)
    } else {
      if (desktop) return res.writeHead(404).end()
      const dist = path.join(dir, mode)
      const file = path.resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname))
      if (!file.startsWith(dist + path.sep)) return res.writeHead(404).end()
      const type = { '.js': 'application/javascript', '.html': 'text/html', '.wasm': 'application/wasm' }
      const bytes = await readFile(file)
      res
        .writeHead(200, { 'content-type': type[path.extname(file)] || 'application/octet-stream' })
        .end(bytes)
    }
  }
  const server = createServer((req, res) => serve(req, res).catch(() => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  return {
    requests,
    origin: 'http://127.0.0.1:' + server.address().port,
    use: (name) => {
      mode = name
    },
  }
}

async function trial(mode, pair, { session, sql }, gateway, executablePath) {
  gateway.use(mode)
  await sql.query('UPDATE editferry_tasks SET title=$1', [firstTitle])
  const state = async () =>
    (
      await sql.query(`SELECT title, title_version,
    (SELECT count(*)::int FROM editferry_private.rename_receipts) AS receipts FROM editferry_tasks`)
    ).rows[0]
  const before = await state()
  const profile = path.join(dir, mode + '-' + pair)
  let context, page, runtime, launchedAt
  async function launch(offline = false) {
    if (desktop) {
      const { desktopClient } = await import('../live/desktop.js')
      launchedAt = performance.timeOrigin + performance.now()
      const device = await desktopClient(executablePath, profile, offline, { chromiumSandbox, args: desktopArgs })
      context = device.context
      page = device.page
      runtime ??= await device.app.evaluate(({ app }) => ({
        app: app.getVersion(),
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        electronNode: process.versions.node,
        noSandbox: app.commandLine.hasSwitch('no-sandbox'),
      }))
      assert.equal(runtime.noSandbox, !chromiumSandbox)
      return
    }
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.EDITFERRY_CHROMIUM || undefined,
      viewport,
      headless: true,
      offline,
      deviceScaleFactor: 1,
      args: ['--disable-background-networking'],
    })
    page = context.pages()[0]
    page.setDefaultTimeout(30000)
    await page.addInitScript(observe, { session, firstTitle })
    await page.goto(gateway.origin)
  }
  const button = (name) => page.getByRole('button', { name, exact: true })
  async function prepare(title) {
    await page.evaluate((value) => {
      window.timings.expected = value
    }, title)
    await page.getByLabel('Task title', { exact: true }).fill(title)
  }
  const samples = []
  try {
    await launch()
    await page.waitForFunction(() => window.timings.read)
    const startup = await page.evaluate(() => ({ shell: timings.shell, firstRead: timings.read }))
    if (desktop) {
      Object.assign(startup, await page.evaluate((launch) => ({
        launchToFirstRead: performance.timeOrigin + timings.read - launch,
        viewport: { width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio },
      }), launchedAt))
    } else {
      await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    }
    await button('Change workspace or task').click()
    await button('Open task').click()
    await page.waitForFunction(() => window.timings.reopened)
    const reopen = await page.evaluate(() => timings.reopened - timings.open)
    const requestStart = gateway.requests.length
    const burstStart = performance.now()
    for (let edit = 1; edit <= renames; edit++) {
      const title = 'Review task brief · revision ' + (edit + 1)
      await prepare(title)
      const rpc = (req) => new URL(req.url()).pathname === '/rest/v1/rpc/editferry_rename_task'
      const [sent] = await Promise.all([page.waitForRequest(rpc), button('Save title').click()])
      // Interact with the real support panel while the rename request is outstanding.
      await page.getByRole('button', { name: /^(Show|Hide) sync details$/ }).click({ force: true })
      const response = await sent.response()
      assert.equal(response?.status(), 200)
      await response.finished()
      await page.waitForFunction(() => timings.synced && timings.detailsRendered)
      const sample = await page.evaluate(() => {
        const { save, pending, synced, frames, detailsClick, detailsRendered } = timings
        const resource = performance
          .getEntriesByType('resource')
          .filter(
            (entry) => entry.name.endsWith('/rest/v1/rpc/editferry_rename_task') && entry.startTime >= save,
          )
          .at(-1)
        if (!resource?.responseEnd) throw Error('Missing completed rename request timing')
        const ack = resource.responseEnd
        return {
          deviceNotice: pending ? pending - save : null,
          serverResponse: ack - save,
          syncedScreen: synced - save,
          detailsDuringRequest: detailsClick >= resource.startTime && detailsClick <= ack,
          detailsRender: detailsRendered - detailsClick,
          frameGaps: frames
            .filter(([start, end]) => start < synced && end > save)
            .map(([start, end]) => end - start),
        }
      })
      if (uploadProfile) {
        const stages = await page.evaluate(uploadStages)
        assert.ok(Object.values(stages).every(Number.isFinite), 'Incomplete upload timings')
        Object.assign(sample, stages)
      }
      samples.push(sample)
      assert.deepEqual(await state(), { title, title_version: before.title_version + edit, receipts: before.receipts + edit })
    }

    let traffic
    if (uploadProfile) {
      // Allow the last checkpoint and any trailing queue notification to finish before measuring idle.
      const burstMs = performance.now() - burstStart
      const burstEnd = gateway.requests.length
      await delay(1500)
      const idleStart = gateway.requests.length
      const scans = await page.evaluate(() => timings.queueScans)
      assert.ok(scans > 0, 'Expected the profiler to observe the real upload queue')
      await delay(5000)
      traffic = {
        burstMs,
        activeRequests: gateway.requests.slice(requestStart, burstEnd),
        drainRequests: gateway.requests.slice(burstEnd, idleStart),
        idleRequests: gateway.requests.slice(idleStart),
        idleQueueScans: (await page.evaluate(() => timings.queueScans)) - scans,
      }
    }

    const offlineTitle = 'Review revised brief offline'
    const online = await state()
    await context.setOffline(true)
    await prepare(offlineTitle)
    await button('Save title').click()
    let offlineNotice = null
    if (mode !== 'direct') {
      await page.waitForFunction(() => timings.pending)
      offlineNotice = await page.evaluate(() => timings.pending - timings.save)
    } else {
      await page.getByText('Cannot deliver the task edit.', { exact: true }).waitFor()
    }
    assert.deepEqual(await state(), online)
    await context.close()
    await launch(true)
    let afterReconnect
    if (mode !== 'direct') {
      await page.getByText(offlineTitle, { exact: true }).waitFor()
      await page.getByText('Saved on this device', { exact: true }).waitFor()
      assert.deepEqual(await state(), online)
      await context.setOffline(false)
      await page.getByText('Synced', { exact: true }).waitFor()
      assert.equal(await page.getByLabel('Task title', { exact: true }).inputValue(), offlineTitle)
      afterReconnect = await state()
      assert.deepEqual(afterReconnect, {
        title: offlineTitle,
        title_version: online.title_version + 1,
        receipts: online.receipts + 1,
      })
    } else {
      await page
        .getByText('Reconnect to verify this device before opening the task.', { exact: true })
        .waitFor()
      if (desktop) {
        await context.setOffline(false)
        const title = page.getByLabel('Task title', { exact: true })
        await title.waitFor()
        assert.equal(await title.inputValue(), online.title)
      }
      afterReconnect = await state()
      assert.deepEqual(afterReconnect, online)
    }
    if (desktop) {
      return { mode, pair, ...startup, reopen, samples, offlineNotice, runtime, offline: { online, afterReconnect } }
    }
    const browser = context.browser().version()
    return { mode, pair, ...startup, reopen, samples, traffic, offlineNotice, browser }
  } finally {
    await context?.close()
  }
}

function distribution(values) {
  const ordered = values.filter(Number.isFinite).sort((a, b) => a - b)
  const quantile = (q) =>
    ordered.length ? Number(ordered[Math.ceil(q * ordered.length) - 1].toFixed(1)) : null
  return { n: ordered.length, p50: quantile(0.5), p95: quantile(0.95) }
}

try {
  const services = await backend(dir, cleanup)
  const gateway = await startGateway(services)
  const clients = new Map()
  for (const mode of modes) clients.set(mode, await buildClient(mode, gateway.origin))
  const trials = []
  for (let pair = 1; pair <= pairs; pair++) {
    for (const mode of pair % 2 ? modes : [...modes].reverse()) {
      console.error(`Pair ${pair}/${pairs} ${mode}`)
      trials.push(await trial(mode, pair, services, gateway, clients.get(mode)))
    }
  }
  const summary = {}
  for (const mode of modes) {
    const rows = trials.filter((row) => row.mode === mode)
    const edits = rows.flatMap((row) => row.samples)
    const timings = ['deviceNotice', 'serverResponse', 'syncedScreen']
    if (uploadProfile) {
      timings.push(
        'commit', 'queue', 'prepareAccess', 'access', 'reserve', 'write', 'acknowledge', 'projection', 'render',
      )
    }
    summary[mode] = Object.fromEntries([
      ...['shell', 'firstRead', ...(desktop ? ['launchToFirstRead'] : []), 'reopen', 'offlineNotice'].map((key) => [
        key,
        distribution(rows.map((r) => r[key])),
      ]),
      ...timings.map((key) => [
        key,
        distribution(edits.map((e) => e[key])),
      ]),
      [
        'detailsRender',
        distribution(edits.filter((e) => e.detailsDuringRequest).map((e) => e.detailsRender)),
      ],
      ['frameGap', distribution(edits.flatMap((e) => e.frameGaps))],
    ])
  }
  console.log(
    JSON.stringify(
      {
        node: process.version,
        ...(desktop ? { runtime: trials[0].runtime, desktopArgs } : { browser: trials[0].browser }),
        cpu: os.cpus()[0].model,
        platform: os.platform() + ' ' + os.release(),
        viewport: desktop ? trials[0].viewport : viewport,
        pairs,
        renames,
        apiDelayMs,
        summary,
        trials,
      },
      null,
      2,
    ),
  )
} finally {
  for (const dispose of cleanup.reverse()) await dispose()
}
