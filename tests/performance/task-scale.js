import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { pilot } from '../../examples/shared/workflow.js'
import { observe } from './observe.js'

const pairs = 8
const extraTasks = 10_000
const round = (ms) => Number(ms.toFixed(1))

async function seedUnrelated(sql, user, otherActors) {
  // Every task has another actor's read grant. The pilot actor can also read every
  // fiftieth task and has a grant without read permission on a different tenth.
  await sql.query(`
    WITH fixture AS (
      SELECT n, md5('scale task ' || n)::uuid AS id,
        CASE WHEN n <= 1000 THEN $1::uuid
          ELSE md5('scale workspace ' || ((n - 1) / 1000))::uuid END AS workspace_id
      FROM generate_series(1, $4::int) AS n
    ), tasks AS (
      INSERT INTO public.editferry_tasks (id, workspace_id, title, private_notes)
      SELECT id, workspace_id, 'Synthetic task ' || n, 'Synthetic server-only notes' FROM fixture
      RETURNING id, workspace_id
    )
    INSERT INTO public.editferry_task_grants (task_id, workspace_id, user_id, read_title, rename_title)
    SELECT t.id, t.workspace_id, ($2::uuid[])[(n % cardinality($2::uuid[])) + 1], true, n % 5 <> 0
    FROM tasks t JOIN fixture f USING (id)
    UNION ALL
    SELECT t.id, t.workspace_id, $3::uuid, n % 50 = 0, false
    FROM tasks t JOIN fixture f USING (id) WHERE n % 50 = 0 OR n % 10 = 1
  `, [pilot.workspace, otherActors.map(({ id }) => id), user.id, extraTasks])
}

async function dataShape(sql, user) {
  const { rows: [tasks] } = await sql.query(`
    SELECT count(*)::int AS tasks, count(DISTINCT workspace_id)::int AS workspaces,
      (count(*) FILTER (WHERE workspace_id = $1))::int AS "tasksInSelectedWorkspace"
    FROM public.editferry_tasks
  `, [pilot.workspace])
  const { rows: [grants] } = await sql.query(`
    SELECT count(*)::int AS grants, count(DISTINCT user_id)::int AS "actorsWithGrants",
      (count(*) FILTER (WHERE read_title AND rename_title))::int AS "readWriteGrants",
      (count(*) FILTER (WHERE read_title AND NOT rename_title))::int AS "readOnlyGrants",
      (count(*) FILTER (WHERE NOT read_title))::int AS "noReadGrants",
      (count(*) FILTER (WHERE user_id = $1 AND read_title))::int AS "selectedActorReadableTasks",
      (count(*) FILTER (WHERE user_id = $1 AND read_title AND workspace_id = $2))::int
        AS "selectedActorReadableTasksInSelectedWorkspace"
    FROM public.editferry_task_grants
  `, [user.id, pilot.workspace])
  return { ...tasks, ...grants }
}

async function waitForTitle(download, expected) {
  const deadline = performance.now() + 30_000
  do {
    const rows = await download()
    if (rows.length) {
      assert.deepEqual(rows, [expected])
      return
    }
    await delay(250)
  } while (performance.now() < deadline)
  throw new Error('PowerSync did not download the expected task before the benchmark')
}

async function waitForSyntheticTask(sql, user, n, downloadedRows) {
  const { rows: [{ workspace_id, ...fields }] } = await sql.query(`
    SELECT id, workspace_id, title, title_version FROM public.editferry_tasks
    WHERE id = md5('scale task ' || $1::int)::uuid
  `, [n])
  await waitForTitle(() => downloadedRows(user, workspace_id, fields.id), {
    id: fields.id, table: 'editferry_tasks', fields,
  })
}

async function probeGrantCount(sql, user, downloadedRows, expectTitleDownload, state) {
  // Keep the 10,001 tasks and other actors' grants fixed. Increase this actor's
  // readable set from every fiftieth task to every tenth task.
  await sql.query(`
    INSERT INTO public.editferry_task_grants (task_id, workspace_id, user_id, read_title, rename_title)
    SELECT t.id, t.workspace_id, $1, true, false
    FROM generate_series(10, $2::int, 10) AS n
    JOIN public.editferry_tasks t ON t.id = md5('scale task ' || n)::uuid
    WHERE n % 50 <> 0
  `, [user.id, extraTasks])
  const { selectedActorReadableTasks } = await dataShape(sql, user)
  assert.equal(selectedActorReadableTasks, 1_001)
  try {
    // Task 10 first becomes readable in this batch. If it arrives, this probe
    // has caught up even in versions of the service that can handle these grants.
    await waitForSyntheticTask(sql, user, 10, downloadedRows)
  } catch (error) {
    if (error.code !== 'PSYNC_S2305') throw error
  }
  try {
    await expectTitleDownload(user, state.title, state.title_version)
    return { selectedActorReadableTasks, downloadedRows: 1 }
  } catch (error) {
    if (error.code !== 'PSYNC_S2305') throw error
    return { selectedActorReadableTasks, httpStatus: error.status, code: error.code, limit: error.limit }
  }
}

function median(values) {
  const order = values.toSorted((a, b) => a - b)
  return round((order[Math.floor((order.length - 1) / 2)] + order[Math.floor(order.length / 2)]) / 2)
}

export async function runTaskScale({
  account, browser, closeBrowser, downloadedRows, expectTitleDownload, rename, renamePath,
  seedTask, sql, taskState,
}) {
  const user = await account()
  const otherActors = [await account(), await account(), await account()]
  await seedTask(user)
  const initial = await taskState()
  await waitForTitle(() => downloadedRows(user, pilot.workspace), {
    id: pilot.task, table: 'editferry_tasks',
    fields: { id: pilot.task, title: initial.title, title_version: initial.title_version },
  })

  let chromium, viewport
  async function trial(size, pair) {
    console.error(`Task scale ${size}, trial ${pair}/${pairs}`)
    const hostLoad1m = round(os.loadavg()[0])
    const before = await taskState()
    const { context, page } = await browser(`scale-${size}-${pair}`, false, async (_context, page) => {
      await page.addInitScript(observe, { session: user.session, firstTitle: before.title })
    })
    try {
      await page.waitForFunction(() => window.timings.read)
      chromium ??= context.browser().version()
      viewport ??= page.viewportSize()
      const title = `Pilot title ${size === 'small' ? 'A' : 'B'}${pair}`
      await page.evaluate((title) => { window.timings.expected = title }, title)
      const [response] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === renamePath &&
          response.request().method() === 'POST'),
        rename(page, title),
      ])
      await page.waitForFunction(() => window.timings.synced)
      const timings = await page.evaluate(() => {
        const { read, save, synced } = window.timings
        const resources = performance.getEntriesByType('resource')
        const access = resources.find(({ name }) => new URL(name).pathname === '/rest/v1/rpc/editferry_task_access')
        const rename = resources.find(({ name }) => new URL(name).pathname === '/rest/v1/rpc/editferry_rename_task')
        return {
          navigationToEditableMs: read, saveToEditableSyncedMs: synced - save,
          navigationToAccessRequestMs: access.startTime, accessRpcMs: access.duration,
          accessResponseToEditableMs: read - access.responseEnd,
          saveToRenameRequestMs: rename.startTime - save, renameRpcMs: rename.duration,
          renameResponseToEditableSyncedMs: synced - rename.responseEnd,
        }
      })
      const revision = before.title_version + 1
      assert.equal(response.status(), 200)
      assert.deepEqual(await response.json(), { status: 'synced', version: revision })
      const { p_actor, p_workspace, p_task, p_operation } = response.request().postDataJSON()
      assert.deepEqual([p_actor, p_workspace, p_task], [user.id, pilot.workspace, pilot.task])
      assert.deepEqual(await taskState(), { title, title_version: revision, receipts: before.receipts + 1 })
      const receipt = await sql.query('SELECT result FROM editferry_private.rename_receipts WHERE actor = $1 AND operation = $2',
        [user.id, p_operation])
      assert.deepEqual(receipt.rows, [{ result: { status: 'synced', version: revision } }])
      const downloadStart = performance.now()
      await expectTitleDownload(user, title, revision)
      timings.freshDownloadMs = performance.now() - downloadStart
      return {
        ...Object.fromEntries(Object.entries(timings).map(([name, ms]) => [name, round(ms)])),
        hostLoad1m,
        downloadedRows: 1, revisionDelta: 1, receiptDelta: 1,
      }
    } finally {
      await closeBrowser(context)
    }
  }

  const sizes = { small: await dataShape(sql, user) }
  const trials = Array.from({ length: pairs }, (_, i) => ({ pair: i + 1 }))
  for (const sample of trials) sample.small = await trial('small', sample.pair)
  await seedUnrelated(sql, user, otherActors)
  await waitForSyntheticTask(sql, user, extraTasks, downloadedRows)
  sizes.large = await dataShape(sql, user)
  assert.equal(sizes.small.tasks, 1)
  assert.equal(sizes.large.tasks - sizes.small.tasks, extraTasks)
  assert.equal(sizes.large.grants, 11_201)
  for (const sample of trials) sample.large = await trial('large', sample.pair)
  console.error('Checking the selected download with 1,001 readable grants for the pilot actor')
  const grantCountProbe = await probeGrantCount(sql, user, downloadedRows, expectTitleDownload, await taskState())

  const metrics = ['navigationToEditableMs', 'saveToEditableSyncedMs', 'navigationToAccessRequestMs',
    'accessRpcMs', 'accessResponseToEditableMs', 'saveToRenameRequestMs', 'renameRpcMs',
    'renameResponseToEditableSyncedMs', 'freshDownloadMs']
  const medians = Object.fromEntries(metrics.map((metric) => [metric, {
    small: median(trials.map(({ small }) => small[metric])),
    large: median(trials.map(({ large }) => large[metric])),
    pairedDelta: median(trials.map(({ small, large }) => large[metric] - small[metric])),
  }]))
  const { rows: [{ server_version: postgres }] } = await sql.query('SHOW server_version')
  const version = async (url) => JSON.parse(await readFile(url, 'utf8')).version
  console.log(JSON.stringify({
    platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0].model,
    node: process.version, chromium, viewport, postgres,
    editferry: await version(new URL('package.json', import.meta.resolve('editferry'))),
    powerSync: await version(new URL('../live/node_modules/@powersync/service-image/package.json', import.meta.url)),
    sizes, medians, trials, grantCountProbe,
  }, null, 2))
}
