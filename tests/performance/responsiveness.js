// Opt-in benchmark. Use scripts/test-packed.sh to supply the packed SDK.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'
import wasm from 'vite-plugin-wasm'
import { editferryWeb } from 'editferry/vite'
import { pilot } from '../../examples/shared/workflow.js'
import { backend } from './backend.js'

const pairs = 6
const assignedTasks = 4
const text = 'review'
const wheelStep = 72
const renameDelayMs = 200
const renamePath = '/rest/v1/rpc/editferry_rename_task'
const viewport = { width: 1280, height: 800 }
const root = fileURLToPath(new URL('./responsiveness/', import.meta.url))
const isRename = (request) => new URL(request.url()).pathname === renamePath && request.method() === 'POST'
const ms = (value) => Number(value.toFixed(2))

async function serve(outDir, restPort) {
  const config = { root, configFile: false, envFile: false, logLevel: 'error', build: { outDir } }
  await build({ ...config, plugins: [editferryWeb({ wasm })] })
  const events = new EventEmitter()
  let renameRequests = 0
  let activeRenames = 0
  const server = await preview({
    ...config,
    plugins: [{
      name: 'delay-rename-transit',
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== renamePath || req.method !== 'POST') return next()
          renameRequests++
          if (++activeRenames === 2) events.emit('overlap')
          const timer = setTimeout(next, renameDelayMs)
          res.once('close', () => {
            activeRenames--
            clearTimeout(timer)
          })
        })
      },
    }],
    preview: {
      host: '127.0.0.1',
      port: 0,
      proxy: {
        '/rest/v1/': { target: 'http://127.0.0.1:' + restPort, rewrite: (url) => url.slice(8) },
      },
    },
  })
  return {
    origin: 'http://127.0.0.1:' + server.httpServer.address().port,
    close: () => server.close(),
    renameRequests: () => renameRequests,
    waitForOverlap: () => once(events, 'overlap', { signal: AbortSignal.timeout(30_000) }),
  }
}

function installProbe({ session, workspace, tasks, endpoint, wheelStep }) {
  if (location.hostname !== '127.0.0.1') return
  localStorage.setItem('sb-127-auth-token', JSON.stringify(session))
  window.setup = { actor: session.user.id, workspace, tasks, endpoint }
  let samples
  window.probe = {
    begin() { samples = { typing: [], scrolling: [] } },
    complete(count) {
      return Object.values(samples).every((list) => list.length === count && list.every(({ frame }) => frame != null))
    },
    finish() {
      const observed = samples
      samples = null
      return observed
    },
  }
  function record(list, event, changed) {
    const sample = { event: event.timeStamp, handler: performance.now() }
    list.push(sample)
    function check() {
      if (samples && changed()) sample.frame = performance.now()
      else if (samples) requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  }
  document.addEventListener('keydown', (event) => {
    if (!samples || !event.isTrusted || event.key.length !== 1 || event.target.tagName !== 'INPUT') return
    const field = event.target
    const expected = field.value + event.key
    record(samples.typing, event, () =>
      field.value === expected && document.querySelector('#draft').textContent === expected)
  }, true)
  document.addEventListener('wheel', (event) => {
    const list = event.target.closest('#task-list')
    if (!samples || !event.isTrusted || !list || event.deltaY !== wheelStep) return
    const expected = (samples.scrolling.length + 1) * wheelStep
    record(samples.scrolling, event, () => list.scrollTop === expected)
  }, { capture: true, passive: true })
}

async function prepare(page) {
  const draft = page.getByLabel('Title draft')
  await draft.fill('')
  await draft.focus()
  await page.locator('#task-list').hover({ position: { x: 180, y: 120 } })
  await page.evaluate(() => {
    document.querySelector('#task-list').scrollTop = 0
    performance.clearResourceTimings()
  })
}

async function interact(page) {
  await page.evaluate(() => window.probe.begin())
  for (const [index, letter] of [...text].entries()) {
    await page.keyboard.press(letter)
    await page.mouse.wheel(0, wheelStep)
    await page.waitForFunction((count) => window.probe.complete(count), index + 1)
  }
  assert.equal(await page.getByLabel('Title draft').inputValue(), text)
  assert.equal(await page.locator('#draft').textContent(), text)
  assert.equal(await page.locator('#task-list').evaluate((list) => list.scrollTop), wheelStep * text.length)
  return page.evaluate(() => window.probe.finish())
}

async function seed(sql, actor) {
  const additional = Array.from({ length: assignedTasks }, () => randomUUID())
  await sql.query(`
    WITH tasks AS (
      INSERT INTO public.editferry_tasks (id, workspace_id, title)
      SELECT id, $2, 'Assigned task ' || n FROM unnest($3::uuid[]) WITH ORDINALITY AS t(id, n)
      RETURNING id, workspace_id
    )
    INSERT INTO public.editferry_task_grants (task_id, workspace_id, user_id, read_title, rename_title)
    SELECT id, workspace_id, $1, true, true FROM tasks
  `, [actor, pilot.workspace, additional])
  return [pilot.task, ...additional]
}

async function state(sql, actor) {
  const { rows } = await sql.query('SELECT id, title, title_version FROM public.editferry_tasks ORDER BY id')
  const { rows: receipts } = await sql.query(
    'SELECT operation, result FROM editferry_private.rename_receipts WHERE actor = $1 ORDER BY operation', [actor],
  )
  return { rows, receipts }
}

async function stage(page, rows, tasks, label) {
  const edits = tasks.map((id, i) => ({
    id, base: rows.find((row) => row.id === id).title_version, title: `Revised task ${i + 1} (${label})`,
  }))
  const stored = await page.evaluate(async (edits) => {
    if (navigator.onLine) throw new Error('Expected the browser to be offline while saving')
    return Promise.all(edits.map(async ({ id, base, title }) => {
      const { editor } = window.fixture.views.get(id)
      const db = window.fixture.db(id)
      await editor.save(title, base)
      const status = await editor.syncStatus()
      const batch = await db.getNextCrudTransaction()
      return { status, queued: batch?.crud.map((entry) => entry.id), count: (await db.getUploadQueueStats()).count }
    }))
  }, edits)
  for (const [index, { status, queued, count }] of stored.entries()) {
    assert.equal(status.state, 'pending')
    assert.equal(status.attempts, 0)
    assert.ok(status.operationId)
    assert.deepEqual(queued, [status.operationId])
    assert.equal(count, 1)
    edits[index].operation = status.operationId
  }
  assert.equal(new Set(edits.map(({ operation }) => operation)).size, edits.length)
  return edits
}

async function waitForRows(page, expected) {
  await page.waitForFunction((rows) => rows.every(({ id, title, title_version }) => {
    const row = window.fixture?.views.get(id)?.row
    return row?.status === 'synced' && row.title === title && row.version === title_version
  }), expected)
}

async function verifyDrain({ page, sql, actor, gateway, before, requestStart, responses, edits }) {
  const edited = new Map(edits.map((edit) => [edit.id, edit]))
  const expected = before.rows.map((row) => edited.has(row.id)
    ? { ...row, title: edited.get(row.id).title, title_version: row.title_version + 1 }
    : row)
  await waitForRows(page, expected)
  await page.waitForFunction(async (ids) => {
    const queues = await Promise.all(ids.map((id) => window.fixture.db(id).getUploadQueueStats()))
    return queues.every(({ count }) => count === 0)
  }, expected.map(({ id }) => id), { polling: 100 })
  const requests = gateway.renameRequests() - requestStart
  assert.equal(requests, edits.length)
  assert.equal(responses.length, edits.length)
  const receipts = new Map(before.receipts.map(({ operation, result }) => [operation, result]))
  for (const response of responses) {
    const { p_actor, p_workspace, p_task, p_operation, p_base, p_title } = response.request().postDataJSON()
    const edit = edited.get(p_task)
    assert.ok(edit && !receipts.has(p_operation))
    assert.deepEqual([p_actor, p_workspace, p_operation, p_base, p_title],
      [actor, pilot.workspace, edit.operation, edit.base, edit.title])
    const result = { status: 'synced', version: edit.base + 1 }
    assert.equal(response.status(), 200)
    assert.deepEqual(await response.json(), result)
    receipts.set(p_operation, result)
  }
  const after = await state(sql, actor)
  assert.deepEqual(after.rows, expected)
  assert.deepEqual(new Map(after.receipts.map(({ operation, result }) => [operation, result])), receipts)
  return {
    pendingEdits: edits.length, renameRequests: requests, revisionDelta: edits.length,
    receiptDelta: after.receipts.length - before.receipts.length, remainingQueued: 0,
  }
}

function inFlight(requests, at) {
  return requests.filter(({ start, end }) => start <= at && at < end).length
}

async function measure(page, samples, count) {
  const requests = await page.evaluate((renamePath) => performance.getEntriesByType('resource')
    .filter((entry) => new URL(entry.name).pathname === renamePath)
    .map(({ requestStart, responseEnd }) => ({ start: requestStart, end: responseEnd })), renamePath)
  assert.equal(requests.length, count)
  assert.ok(requests.every(({ start, end }) => start > 0 && end > start))
  const firstEvent = Math.min(samples.typing[0].event, samples.scrolling[0].event)
  return {
    peakConcurrentRenames: Math.max(0, ...requests.map(({ start }) => inFlight(requests, start))),
    renameSpanMs: count
      ? ms(Math.max(...requests.map(({ end }) => end)) - Math.min(...requests.map(({ start }) => start)))
      : null,
    renameIntervalsMs: requests.map(({ start, end }) => [ms(start - firstEvent), ms(end - firstEvent)]),
    ...Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, values.map(({ event, handler, frame }) => ({
      eventOffsetMs: ms(event - firstEvent),
      eventToHandlerMs: ms(handler - event),
      eventToObservedFrameMs: ms(frame - event),
      renamesInFlightAtEvent: inFlight(requests, event),
    }))])),
  }
}

function stats(samples) {
  const ordered = samples.map((sample) => sample.eventToObservedFrameMs).toSorted((a, b) => a - b)
  const at = (q) => ordered[Math.ceil(q * ordered.length) - 1] ?? null
  return { samples: ordered.length, p50: at(0.5), p95: at(0.95), max: ordered.at(-1) ?? null }
}

const sdkDir = new URL('../../node_modules/editferry', import.meta.url)
assert.ok(!(await lstat(sdkDir)).isSymbolicLink() && import.meta.resolve('editferry') === sdkDir.href + '/index.js',
  'Run this benchmark using npm run benchmark:web -- --responsiveness to use the packed SDK')
const dir = await mkdtemp(path.join(os.tmpdir(), 'editferry-responsiveness-'))
const cleanup = [() => rm(dir, { recursive: true, force: true })]
try {
  const services = await backend(dir, cleanup)
  const { sql, session } = services
  const actor = session.user.id
  const tasks = await seed(sql, actor)
  // Keep the five long-lived HTTP/1.1 streams off the REST origin, with a
  // connection available on the PowerSync origin for write checkpoints.
  const gateway = await serve(path.join(dir, 'dist'), services.restPort)
  cleanup.push(gateway.close)
  const context = await chromium.launchPersistentContext(path.join(dir, 'browser'), {
    executablePath: process.env.EDITFERRY_CHROMIUM || undefined,
    headless: true, viewport, deviceScaleFactor: 1,
    args: ['--disable-background-networking'],
  })
  cleanup.push(() => context.close())
  const page = context.pages()[0]
  page.setDefaultTimeout(30_000)
  const responses = []
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.name))
  page.on('response', (response) => { if (isRename(response.request())) responses.push(response) })
  await page.addInitScript(installProbe, {
    session, workspace: pilot.workspace, tasks, endpoint: 'http://127.0.0.1:' + services.syncPort, wheelStep,
  })
  await page.goto(gateway.origin)
  try {
    await waitForRows(page, (await state(sql, actor)).rows)
  } catch (error) {
    const startup = await page.evaluate(() => ({
      scopes: Array.from(window.fixture?.views.values() ?? [], ({ row, connection, session }) =>
        ({ status: row.status, access: row.access, connection, signedIn: Boolean(session) })),
      resources: performance.getEntriesByType('resource').map(({ name, responseStatus }) =>
        [new URL(name).pathname, responseStatus]),
    }))
    throw new Error('Could not load the benchmark screen: ' + JSON.stringify({ startup, pageErrors }), { cause: error })
  }
  await prepare(page)
  await interact(page) // Warm up the same input and list before the measured pairs.
  const trials = []
  for (let pair = 1; pair <= pairs; pair++) {
    const order = pair % 2 ? ['idle', 'draining'] : ['draining', 'idle']
    for (const arm of order) {
      console.error(`Responsiveness pair ${pair}/${pairs}, ${arm}`)
      const before = await state(sql, actor)
      const requestStart = gateway.renameRequests()
      responses.length = 0
      await prepare(page)
      let edits = []
      if (arm === 'draining') {
        await context.setOffline(true)
        edits = await stage(page, before.rows, tasks.slice(1), pair)
        assert.deepEqual(await state(sql, actor), before)
        assert.equal(gateway.renameRequests(), requestStart)
        await Promise.all([gateway.waitForOverlap(), context.setOffline(false)])
      }
      const hostLoad1m = ms(os.loadavg()[0])
      const samples = await interact(page)
      const result = await verifyDrain({ page, sql, actor, gateway, before, requestStart, responses, edits })
      trials.push({ pair, arm, hostLoad1m, ...result, ...await measure(page, samples, edits.length) })
    }
  }

  // Closing a scope also closes its upload path. Check that the edit survives
  // until the host mounts that scope again.
  const hidden = tasks.at(-1)
  const before = await state(sql, actor)
  const requestStart = gateway.renameRequests()
  responses.length = 0
  await context.setOffline(true)
  const edits = await stage(page, before.rows, [hidden], 'reopen')
  await page.evaluate((id) => window.hideTask(id), hidden)
  await page.waitForFunction((id) => window.fixture.db(id).closed, hidden)
  await context.setOffline(false)
  const closedOnlineMs = 1000
  await delay(closedOnlineMs)
  assert.deepEqual(await state(sql, actor), before)
  assert.equal(gateway.renameRequests(), requestStart)
  await page.evaluate(() => window.hideTask(null))
  const unmounted = {
    closedOnlineMs, requestsWhileClosed: 0,
    ...await verifyDrain({ page, sql, actor, gateway, before, requestStart, responses, edits }),
  }

  const summary = Object.fromEntries(['typing', 'scrolling'].map((name) => {
    const samples = (arm) => trials.filter((trial) => trial.arm === arm).flatMap((trial) => trial[name])
    return [name, {
      idle: stats(samples('idle')),
      draining: stats(samples('draining')),
      duringRename: stats(samples('draining').filter((sample) => sample.renamesInFlightAtEvent > 0)),
      duringConcurrentRenames: stats(samples('draining').filter((sample) => sample.renamesInFlightAtEvent > 1)),
    }]
  }))
  assert.ok(Object.values(summary).every(({ duringRename }) => duringRename.samples > 0),
    'No typing or scrolling sample overlapped a rename request')
  assert.ok(trials.some(({ peakConcurrentRenames }) => peakConcurrentRenames > 1),
    'No rename requests overlapped')
  console.log(JSON.stringify({
    node: process.version, browser: context.browser().version(), cpu: os.cpus()[0].model, viewport,
    pairs, mountedScopes: tasks.length, renameDelayMs, summary, trials, unmounted,
  }, null, 2))
} finally {
  for (const dispose of cleanup.reverse()) await dispose()
}
