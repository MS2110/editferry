import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { verifyDownloadScope } from 'editferry/testing'

const migrationDir = 'supabase/migrations/'

export function priorPilot(root, revision = '4c841040b09900d42d262b77b00745f75641c162') {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const previous = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).trim()
  const files = git('ls-tree', '-r', '--name-only', previous, '--', migrationDir).trim().split('\n')
  return {
    migrations: new Map(files.map((file) => [file.slice(migrationDir.length), git('show', `${previous}:${file}`)])),
    rules: git('show', `${previous}:powersync/sync-config.yaml`),
    token: randomBytes(32).toString('hex'),
  }
}

// The service can answer its HTTP readiness probe while the next config is still replicating.
export async function waitForActiveConfig(origin, token, rules) {
  const deadline = performance.now() + 30_000
  while (performance.now() < deadline) {
    const response = await fetch(origin + '/api/sync-rules/v1/current', {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) {
      const { data } = await response.json()
      if (data.current.content === rules) return
    } else {
      await response.body?.cancel()
      assert.equal(response.status, 422, 'Could not read the active PowerSync config')
    }
    await delay(250)
  }
  throw new Error('PowerSync did not activate the expected sync config')
}

export async function upgradeScenario({
  sql, pilot, account, seedTask, taskState, browser, login, rename, see, expectLocalTitle,
  downloadedRows, titleRows, upgradePowerSync, closeBrowser,
}) {
  const user = await account()
  const unassigned = await account()
  await seedTask(user)
  const writer = await browser('device-a')
  const reader = await browser('device-b')
  await Promise.all([login(writer.page, user), login(reader.page, user)])
  await Promise.all([expectLocalTitle(writer.page, 'First title', 1), expectLocalTitle(reader.page, 'First title', 1)])

  // Create title history while the prior rules are serving clients. Only the offline rename uses the RPC.
  const currentTitle = 'Title before upgrade'
  await sql.query('UPDATE public.editferry_tasks SET title = $1 WHERE id = $2', [currentTitle, pilot.task])
  await Promise.all([expectLocalTitle(writer.page, currentTitle, 2), expectLocalTitle(reader.page, currentTitle, 2)])
  // The old engine may already have compacted earlier revisions.
  const beforeUpgrade = await downloadedRows(user, pilot.workspace)
  assert.deepEqual(beforeUpgrade.at(-1), titleRows(currentTitle, 2)[0])

  const draft = 'Offline upgrade rename'
  await writer.page.waitForFunction(() => location.protocol === 'editferry:' || navigator.serviceWorker.controller)
  await writer.context.setOffline(true)
  await rename(writer.page, draft)
  await see(writer.page, 'Saved on this device')
  await see(writer.page, draft)
  await writer.page.getByRole('button', { name: 'Show sync details' }).click()
  const trace = writer.page.getByText(/^Operation ID · [a-f\d-]{36}$/i)
  const operation = (await trace.innerText()).split(' · ')[1]
  await closeBrowser(writer.context)

  await upgradePowerSync()
  assert.deepEqual(await taskState(), { title: currentTitle, title_version: 2, receipts: 0 })
  await verifyDownloadScope({
    download: ({ viewer, workspace }) => downloadedRows(viewer, workspace),
    allowed: { viewer: user, workspace: pilot.workspace },
    wrongWorkspace: { viewer: user, workspace: randomUUID() },
    unassigned: { viewer: unassigned, workspace: pilot.workspace },
    expectedRows: titleRows(currentTitle, 2),
  })
  console.log('PASS fresh downloads under the new rules deliver only the current authorized title and allowed fields')

  const reopened = await browser('device-a', true)
  await see(reopened.page, draft)
  await see(reopened.page, 'Saved on this device')
  assert.deepEqual(await taskState(), { title: currentTitle, title_version: 2, receipts: 0 })
  await reopened.context.setOffline(false)
  await Promise.all([expectLocalTitle(reopened.page, draft, 3), expectLocalTitle(reader.page, draft, 3)])
  assert.deepEqual(await taskState(), { title: draft, title_version: 3, receipts: 1 })
  const receipt = await sql.query('SELECT actor, operation, result FROM editferry_private.rename_receipts')
  assert.deepEqual(receipt.rows, [{ actor: user.id, operation, result: { status: 'synced', version: 3 } }])
  assert.deepEqual(await downloadedRows(user, pilot.workspace), titleRows(draft, 3))
  console.log('PASS offline draft survived the upgrade, applied one rename and receipt, and reached the original reader')
}
