// Compare production web builds against the same disposable loopback backend.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
import { observe } from './observe.js'

const web = fileURLToPath(new URL('../../examples/web/', import.meta.url))
const permissionTrial = process.argv.includes('--permission')
const modes = permissionTrial ? ['sequential', 'overlap'] : ['split', 'inline']
const sdkEntry = fileURLToPath(import.meta.resolve('editferry'))
const sequentialEntry = permissionTrial && execFileSync('git', ['show', 'c9531e7:packages/editferry/index.js'], {
  cwd: web, encoding: 'utf8',
})
const pairs = permissionTrial ? 12 : 6
const apiDelayMs = 100
const viewport = { width: 1280, height: 800 }
const firstTitle = 'Review task brief'
const dir = await mkdtemp(path.join(os.tmpdir(), 'editferry-startup-'))
const cleanup = [() => rm(dir, { recursive: true, force: true })]

async function buildClient(mode, origin) {
  await build({
    root: web,
    configFile: path.join(web, 'vite.config.js'),
    envFile: false,
    logLevel: 'error',
    define: {
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(origin),
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('loopback-fixture'),
      'import.meta.env.VITE_POWERSYNC_URL': JSON.stringify(origin + '/powersync'),
      'import.meta.env.VITE_EDITFERRY_RENAME_TRANSPORT': JSON.stringify('rpc'),
    },
    plugins: mode === 'sequential' ? [{
      name: 'sequential-permission-baseline',
      enforce: 'pre',
      load(id) { if (id === sdkEntry) return sequentialEntry },
    }] : [],
    worker: { rollupOptions: { output: { inlineDynamicImports: mode === 'inline' } } },
    build: { outDir: path.join(dir, mode), emptyOutDir: true },
  })
}

async function gateway({ restPort, syncPort }) {
  const routes = new Map([
    ['/rest/v1', restPort],
    ['/powersync', syncPort],
  ])
  let mode, traces
  async function serve(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = [...routes.keys()].find((prefix) => url.pathname.startsWith(prefix + '/'))
    const trace = {
      path: url.pathname,
      destination: req.headers['sec-fetch-dest'],
      reload: req.headers['cache-control'] === 'no-cache',
      received: Date.now(),
    }
    traces.push(trace)
    res.on('finish', () => {
      trace.finished = Date.now()
      trace.status = res.statusCode
    })
    if (route) {
      await delay(apiDelayMs)
      if (res.destroyed) return
      const upstream = request(
        {
          host: '127.0.0.1',
          port: routes.get(route),
          path: url.pathname.slice(route.length) + url.search,
          method: req.method,
          headers: req.headers,
        },
        (response) => {
          res.writeHead(response.statusCode, response.headers)
          response.once('data', () => { trace.firstBytes = Date.now() })
          response.pipe(res)
        },
      )
      upstream.on('error', () => res.destroy())
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
    } else {
      const root = path.join(dir, mode)
      const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname))
      if (!file.startsWith(root + path.sep)) return res.writeHead(404).end()
      const type = { '.js': 'application/javascript', '.html': 'text/html', '.wasm': 'application/wasm' }
      const bytes = await readFile(file)
      trace.bytes = bytes.length
      res.writeHead(200, { 'content-type': type[path.extname(file)] || 'application/octet-stream' }).end(bytes)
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
    origin: 'http://127.0.0.1:' + server.address().port,
    begin(arm) {
      mode = arm
      traces = []
      return traces
    },
  }
}

function watchWorkers() {
  const workerStarts = (window.workerStarts = [])
  window.Worker = new Proxy(Worker, {
    construct(target, args, newTarget) {
      workerStarts.push(performance.now())
      return Reflect.construct(target, args, newTarget)
    },
  })
}

async function trial(mode, pair, { session }, server) {
  const traces = server.begin(mode)
  const context = await chromium.launchPersistentContext(path.join(dir, `${mode}-${pair}`), {
    executablePath: process.env.EDITFERRY_CHROMIUM || undefined,
    viewport,
    headless: true,
    deviceScaleFactor: 1,
    args: ['--disable-background-networking'],
  })
  try {
    const page = context.pages()[0]
    await page.addInitScript(observe, { session, firstTitle })
    await page.addInitScript(watchWorkers)
    await page.goto(server.origin)
    await page.waitForFunction(() => timings.read)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await page.getByRole('button', { name: 'Change workspace or task' }).click()
    await page.getByRole('button', { name: 'Open task', exact: true }).click()
    await page.waitForFunction(() => timings.reopened)
    const ui = await page.evaluate(() => {
      const accessRpc = '/rest/v1/rpc/editferry_task_access'
      return {
        origin: performance.timeOrigin,
        shell: timings.shell,
        cold: timings.read,
        open: timings.open,
        warm: timings.reopened - timings.open,
        workerStarts,
        resources: performance.getEntriesByType('resource').filter((entry) => new URL(entry.name).pathname === accessRpc)
          .map(({ startTime, responseEnd }) => ({ startTime, responseEnd })),
      }
    })
    const { origin, resources, ...screen } = ui
    assert.equal(screen.workerStarts.length, 2)
    assert.equal(resources.length, 2)
    assert.ok(resources[0].responseEnd < screen.cold && screen.open < resources[1].startTime)
    assert.ok(resources[1].responseEnd < screen.open + screen.warm)
    const [coldAccess, warmAccess] = resources
    return {
      mode, pair, ...screen, coldAccess, warmAccess,
      requests: traces.map(({ received, finished, firstBytes, ...rest }) => ({
        ...rest,
        received: received - origin,
        finished: finished == null ? null : finished - origin,
        firstBytes: firstBytes == null ? null : firstBytes - origin,
      })),
      browser: context.browser().version(),
    }
  } finally {
    await context.close()
  }
}

function stats(values) {
  const ordered = values.toSorted((a, b) => a - b)
  const at = (q) => Number(ordered[Math.ceil(q * ordered.length) - 1].toFixed(1))
  return { p50: at(0.5), p95: at(0.95) }
}

try {
  const services = await backend(dir, cleanup)
  const server = await gateway(services)
  for (const mode of modes) await buildClient(mode, server.origin)
  const trials = []
  for (let pair = 1; pair <= pairs; pair++) {
    for (const mode of pair % 2 ? modes : modes.toReversed()) {
      console.error(`Pair ${pair}/${pairs} ${mode}`)
      trials.push(await trial(mode, pair, services, server))
    }
  }
  const timings = {
    shell: (row) => row.shell,
    cold: (row) => row.cold,
    coldWorkerStartToAccess: (row) => row.coldAccess.startTime - row.workerStarts[0],
    coldAccess: (row) => row.coldAccess.responseEnd - row.coldAccess.startTime,
    coldAfterAccess: (row) => row.cold - row.coldAccess.responseEnd,
    warm: (row) => row.warm,
    warmCloseAndMount: (row) => row.workerStarts[1] - row.open,
    warmWorkerStartToAccess: (row) => row.warmAccess.startTime - row.workerStarts[1],
    warmAccess: (row) => row.warmAccess.responseEnd - row.warmAccess.startTime,
    warmAfterAccess: (row) => row.open + row.warm - row.warmAccess.responseEnd,
  }
  const summary = Object.fromEntries(modes.map((mode) => {
    const rows = trials.filter((row) => row.mode === mode)
    return [mode, Object.fromEntries(Object.entries(timings).map(([name, time]) => [name, stats(rows.map(time))]))]
  }))
  console.log(JSON.stringify({ node: process.version, browser: trials[0].browser, cpu: os.cpus()[0].model,
    pairs, apiDelayMs, summary, trials }, null, 2))
} finally {
  for (const dispose of cleanup.reverse()) await dispose()
}
