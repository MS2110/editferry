import assert from 'node:assert/strict'
import path from 'node:path'

// Update the static directory at one URL, as a deploy would. Gate the API separately so
// the browser can discover a new shell while the user's edit is still pending.
export function createShellDeployment(dir) {
  return {
    release: 'release-a',
    network: 'online',
    missingWasm: false,
    failedDownloads: 0,
    get directory() { return path.join(dir, this.release) },
    intercept(pathname, res) {
      // Only Cache Storage can supply shell files on a cold offline launch.
      res.setHeader('Cache-Control', 'no-store')
      if (this.network === 'offline') {
        res.destroy()
      } else if (pathname === '/observer') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Test tab</title>')
      } else if (this.missingWasm && /^\/app\/release-b\/wa-sqlite-async-[^/]+\.wasm$/.test(pathname)) {
        this.failedDownloads++
        res.writeHead(503).end()
      } else if (this.network === 'shell-only' && !pathname.startsWith('/app/')) {
        res.writeHead(503).end()
      } else {
        return false
      }
      return true
    },
  }
}

// This page is outside the worker scope. It observes native events and can stay open
// after every controlled tab has closed without delaying activation.
async function observeUpdates(context, origin) {
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  await page.goto(origin + '/observer')
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/app/')
    window.registration = registration
    window.updates = []
    function observe(worker) {
      const states = [worker.state]
      window.updates.push(states)
      worker.addEventListener('statechange', () => states.push(worker.state))
    }
    registration.addEventListener('updatefound', () => observe(registration.installing))
    if (registration.installing) observe(registration.installing)
    if (registration.waiting) observe(registration.waiting)
  })
  return page
}

async function expectBuild(page, release) {
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated')
  const entry = await page.locator('script[type="module"][src]').getAttribute('src')
  assert.ok(entry.startsWith('/app/' + release + '/'), 'Expected the HTML and entry script for ' + release)
}

async function pendingId(page, title, see) {
  await see(page, title)
  await see(page, 'Saved on this device')
  await page.getByRole('button', { name: 'Show sync details' }).click()
  const label = await page.getByText(/^Operation ID · [a-f\d-]{36}$/i).innerText()
  return label.split(' · ')[1]
}

export async function shellUpdateScenario({
  origin, deployment, account, seedTask, browser, closeBrowser, login, rename, see,
  expectLocalTitle, taskState, sql, countRenameRequests,
}) {
  const user = await account()
  await seedTask(user)
  const title = 'Saved before the web deploy'
  let writer = await browser('device-a')
  await login(writer.page, user)
  await expectLocalTitle(writer.page, 'First title', 1)
  await expectBuild(writer.page, 'release-a')
  let observer = await observeUpdates(writer.context, origin)

  await writer.context.setOffline(true)
  await rename(writer.page, title)
  const operation = await pendingId(writer.page, title, see)
  deployment.release = 'release-b'
  deployment.missingWasm = true
  deployment.network = 'shell-only'
  await writer.context.setOffline(false)

  // A normal in-scope navigation lets Chromium check sw.js while A controls the editor.
  let tab = await writer.context.newPage()
  await tab.goto(origin + '/app/')
  await observer.waitForFunction(() => window.updates.some(states =>
    states.includes('installing') && states.includes('redundant')))
  assert.ok(deployment.failedDownloads > 0, 'The B install must fail on a real SQLite WASM request')
  await expectBuild(writer.page, 'release-a')
  console.log('PASS a missing B WASM download made the installing worker redundant while A controlled the editor')

  async function restartOffline(release) {
    deployment.network = 'offline'
    await closeBrowser(writer.context)
    writer = await browser('device-a', true)
    await expectBuild(writer.page, release)
    assert.equal(await pendingId(writer.page, title, see), operation)
    const rows = await writer.page.evaluate(() => window.readTaskRows())
    const resources = await Promise.all(writer.page.workers().map(worker => worker.evaluate(() => ({
      script: new URL(self.location.href).pathname,
      wasm: performance.getEntriesByType('resource').map(e => new URL(e.name).pathname).filter(p => p.endsWith('.wasm')),
    }))))
    const base = '/app/' + release + '/'
    const sqliteLoaded = resources.some(({ script, wasm }) =>
      script.startsWith(base) && wasm.some(file => file.startsWith(base)))
    assert.ok(sqliteLoaded, 'The SQLite worker must execute and load WASM from ' + release)
    assert.equal(rows[0].title_version, 1)
    assert.equal(rows[0].title, 'First title')
  }
  await restartOffline('release-a')
  console.log('PASS a cold offline launch ran A and read the original pending operation and SQLite row')

  deployment.missingWasm = false
  deployment.network = 'shell-only'
  // Load the observer before another scoped navigation starts the successful update.
  await writer.context.setOffline(false)
  observer = await observeUpdates(writer.context, origin)
  tab = await writer.context.newPage()
  await tab.goto(origin + '/app/')
  await observer.waitForFunction(() =>
    window.registration.waiting?.state === 'installed' && window.registration.active?.state === 'activated')
  await expectBuild(writer.page, 'release-a')
  await expectBuild(tab, 'release-a')
  await writer.page.close()
  assert.equal(await tab.evaluate(async () => (await navigator.serviceWorker.getRegistration()).waiting?.state), 'installed')
  await tab.close()
  await observer.waitForFunction(() => window.updates.some(states =>
    states.includes('installed') && states.includes('activated')))
  console.log('PASS B waited until both A-controlled tabs closed and then activated')

  await restartOffline('release-b')
  assert.deepEqual(await taskState(), { title: 'First title', title_version: 1, receipts: 0 })
  assert.equal(countRenameRequests(), 0)
  deployment.network = 'online'
  await writer.context.setOffline(false)
  await expectLocalTitle(writer.page, title, 2)
  assert.deepEqual(await taskState(), { title, title_version: 2, receipts: 1 })
  const receipt = await sql.query('SELECT actor, operation, result FROM editferry_private.rename_receipts')
  assert.deepEqual(receipt.rows, [{ actor: user.id, operation, result: { status: 'synced', version: 2 } }])
  assert.equal(countRenameRequests(), 1)
  console.log('PASS B reopened the original offline edit and synced one RPC, one matching receipt and one revision')
}
