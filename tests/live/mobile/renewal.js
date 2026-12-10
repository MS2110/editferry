import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

const pending = 'Saved on this device'
const locked = 'Reconnect to verify this device before opening the task.'
const accessPath = '/rest/v1/rpc/editferry_task_access'

function claims(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
  } catch {
    throw new Error('The local fixture received an invalid access token.')
  }
}

function expiry(session) {
  return Math.min(session.expires_at, claims(session.access_token).exp) * 1000
}

// Keep the app bundle available like an installed bundle. Intercept every backend
// route before navigation, including the first Auth request on a cold launch.
function connection(renamePath, fullOutage) {
  const net = { online: true, checkedOnline: false, refreshRequests: [], deliveries: [], blockedRefreshes: 0 }
  net.attach = async (context, page) => {
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === accessPath && response.ok()) net.checkedOnline = true
    })
    await context.route((url) => /^\/(auth\/v1|rest\/v1|powersync)\//.test(url.pathname), async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const auth = url.pathname.startsWith('/auth/v1/')
      const refresh = auth && url.searchParams.get('grant_type') === 'refresh_token'
      if (!net.online && (!auth || fullOutage)) {
        if (refresh) net.blockedRefreshes++
        return route.abort('internetdisconnected')
      }
      if (refresh) net.refreshRequests.push(Date.now())
      if (url.pathname === renamePath) {
        const authorization = await request.headerValue('authorization')
        net.deliveries.push({
          body: request.postData(),
          token: authorization?.startsWith('Bearer ') ? claims(authorization.slice(7)) : null,
          checkedOnline: net.checkedOnline,
        })
      }
      await route.continue()
    })
  }
  net.connect = async ({ context, page }, online) => {
    net.online = online
    if (fullOutage) await context.setOffline(!online)
    await page.evaluate((value) => window.renewal.setConnected(value), online)
  }
  return net
}

async function hidden(page, titles) {
  for (const title of titles) assert.equal(await page.getByText(title, { exact: true }).count(), 0)
  assert.equal(await page.getByLabel('Task title', { exact: true }).count(), 0)
}

async function reopenOffline(browser, profile, device, net, titles) {
  await device.context.close()
  const blocked = net.blockedRefreshes
  const reopened = await browser(profile, false, async (context, page) => {
    await net.attach(context, page)
    // Remember even a transient render of a protected title during startup.
    await page.addInitScript((titles) => {
      window.disclosed = false
      new MutationObserver(() => {
        if (titles.some(title => document.body?.textContent.includes(title)) ||
          document.querySelector('[aria-label="Task title"]')) window.disclosed = true
      }).observe(document, { subtree: true, childList: true, characterData: true })
    }, titles)
  })
  await reopened.page.getByRole('button', { name: 'Sign in', exact: true }).waitFor({ timeout: 90_000 })
  assert.ok(net.blockedRefreshes > blocked, 'The reopened client should try its stored credential while offline.')
  assert.equal(await reopened.page.evaluate(() => window.disclosed), false)
  await hidden(reopened.page, titles)
  return reopened
}

export async function runMobileRenewal({
  account, seedTask, grantTask, browser, see, rename, taskState, expectLocalTitle, login,
  sql, pilot, jwtLifetime, renamePath, loseFirstReply, assertRetried, fullOutage, revokeLogin,
}) {
  const owner = await account()
  const observer = await account()
  await seedTask(owner)
  await grantTask(observer, { rename: false })
  const net = connection(renamePath, fullOutage)
  const peerNet = connection(renamePath, fullOutage)
  let [phone, peer] = await Promise.all([
    browser('device-a', false, net.attach),
    browser('device-b', false, fullOutage ? peerNet.attach : undefined),
  ])
  await login(peer.page, observer)
  const before = await taskState()
  await expectLocalTitle(peer.page, before.title, before.title_version)
  const auth = () => phone.page.evaluate(() => window.renewal.auth())
  const task = () => phone.page.evaluate(() => window.renewal.task())
  const foreground = (active) => phone.page.evaluate((value) => window.renewal.setForeground(value), active)
  const { deliveries, refreshRequests } = net
  await login(phone.page, owner)
  await expectLocalTitle(phone.page, before.title, before.title_version)
  const { signedIn } = await auth()
  const original = claims(signedIn.access_token)
  const oldExpiry = expiry(signedIn)
  assert.ok(signedIn.user.id === owner.id && original.sub === owner.id && original.session_id,
    'The original session should belong to the editing account and have a login identifier.')
  assert.equal(original.exp - original.iat, jwtLifetime, 'Local Auth should issue the configured short JWT.')
  const { lease } = await task()
  assert.ok(lease.login === original.session_id, 'The verified lease should bind to the original login.')
  assert.equal(lease.until, oldExpiry, 'The original lease should end at the short session expiry.')

  if (fullOutage) {
    await peerNet.connect(peer, false)
    const token = await peer.page.evaluate(() => window.renewal.auth().current.access_token)
    await revokeLogin(token)
  }
  await net.connect(phone, false)
  const title = 'Saved before automatic renewal'
  await rename(phone.page, title)
  await see(phone.page, pending)
  const saved = await task()
  const operation = saved.draft?.id
  assert.ok(operation && saved.draft.title === title && saved.draft.base === before.title_version &&
    saved.draft.status === 'pending' && saved.draft.attempts === 0 && saved.queued === 1,
  'The original rename should be pending with one queue entry and no delivery attempts.')
  if (fullOutage) {
    await delay(Math.max(0, oldExpiry - Date.now()))
    assert.ok(net.blockedRefreshes > 0 && !refreshRequests.length && !(await auth()).renewed,
      'The original short session should expire with Auth unreachable.')
  } else {
    await foreground(false)
    await see(phone.page, 'Verifying task access…')
    assert.equal(await phone.page.getByText(title, { exact: true }).count(), 0)

    // Supabase JS 2.120 can refresh from a ticker below 120s, while getSession's
    // eager refresh starts below 90s. Leave enough time for the resumed RPC check.
    await delay(Math.max(0, oldExpiry - Date.now() - 108_000))
    assert.equal(refreshRequests.length, 0, 'Auth should not have refreshed while the app was backgrounded.')
    await foreground(true)
    await phone.page.waitForFunction(() => !!window.renewal.auth().renewed, undefined, { timeout: 12_000 })
    assert.equal(refreshRequests.length, 1, 'Foreground should start one real Auth refresh request.')
    const remaining = oldExpiry - refreshRequests[0]
    assert.ok(remaining > 90_000 && remaining < 120_000,
      'Auth should refresh inside the automatic timer window and outside the eager getSession window.')
    const { renewed } = await auth()
    const next = claims(renewed.access_token)
    assert.ok(renewed.user.id === owner.id && next.sub === owner.id && next.session_id === original.session_id,
      'Automatic renewal should preserve the actor and original login.')
    assert.ok(renewed.access_token !== signedIn.access_token && renewed.refresh_token !== signedIn.refresh_token &&
      expiry(renewed) > oldExpiry, 'Auth should rotate the credentials and extend the session.')
    await see(phone.page, pending)
    assert.equal((await task()).lease.until, oldExpiry, 'Auth renewal alone should not extend the offline lease.')
    console.log('PASS foreground Auth timer rotated the short session while the original rename stayed pending')
  }

  await phone.page.getByText(locked, { exact: true }).waitFor({ timeout: fullOutage ? 2_000 : jwtLifetime * 1000 })
  assert.ok(Date.now() >= oldExpiry, 'The verified lease should lock at its original expiry.')
  const titles = [before.title, title]
  await hidden(phone.page, titles)
  const expired = await task()
  assert.ok(expired.opens === saved.opens && expired.draft?.id === operation && expired.draft.status === 'pending' &&
    expired.draft.attempts === 0 && expired.queued === 1, 'Expiry should preserve the original queued edit in its scope.')
  assert.deepEqual(await taskState(), before)
  assert.equal(deliveries.length, 0, 'The pending edit should reach no rename endpoint before reconnect.')
  console.log('PASS the original lease expired naturally and hid the draft without deleting it or reaching PostgREST')

  if (fullOutage) {
    await see(peer.page, locked)
    await hidden(peer.page, titles)
    const reopened = await Promise.all([
      reopenOffline(browser, 'device-a', phone, net, titles),
      reopenOffline(browser, 'device-b', peer, peerNet, titles),
    ])
    phone = reopened[0]
    peer = reopened[1]
    assert.deepEqual(await taskState(), before)
    console.log('PASS both expired profiles reopened offline without showing the cached or pending title')

    const refused = peer.page.waitForResponse(response => {
      const url = new URL(response.url())
      return url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token'
    }, { timeout: 90_000 })
    await peerNet.connect(peer, true)
    const refusal = await refused
    const { error_code, code } = await refusal.json()
    assert.ok(!refusal.ok() && ['refresh_token_not_found', 'session_not_found', 'session_expired'].includes(error_code ?? code),
      'Local Auth should reject the revoked credential as an invalid session.')
    await peer.page.waitForFunction(() => window.renewal.auth().current === null &&
      !Object.keys(localStorage).some(key => /^sb-.*-auth-token$/.test(key)))
    await hidden(peer.page, titles)
    assert.equal(await peer.page.evaluate(() => window.disclosed), false)
    assert.equal(peerNet.deliveries.length, 0)
    await login(peer.page, observer)
    await expectLocalTitle(peer.page, before.title, before.title_version)
    console.log('PASS a revoked refresh credential required a new sign-in on the observer profile')
    assert.equal(await phone.page.evaluate(() => window.disclosed), false)
  } else {
    loseFirstReply()
  }
  net.checkedOnline = false
  await net.connect(phone, true)
  if (fullOutage) {
    await phone.page.waitForFunction(() => !!window.renewal.auth().renewed, undefined, { timeout: 90_000 })
    const { renewed } = await auth()
    assert.ok(renewed.refresh_token !== signedIn.refresh_token && expiry(renewed) > oldExpiry &&
      claims(renewed.access_token).session_id === original.session_id,
      'The original expired login should renew automatically from the persisted credential.')
  }
  const version = before.title_version + 1
  await Promise.all([expectLocalTitle(phone.page, title, version), expectLocalTitle(peer.page, title, version)])
  await phone.page.waitForFunction(async () => (await window.renewal.task()).queued === 0)
  const synced = await task()
  assert.ok(synced.lease.login === original.session_id && synced.lease.checked >= oldExpiry,
    'An online access check should renew the lease in the original scope and login.')
  assert.ok(synced.lease.until > Date.now() && synced.lease.until <= expiry((await auth()).current) &&
    synced.lease.until <= synced.lease.checked + pilot.windowMs, 'The new lease should remain bounded by the current session and offline window.')
  assert.ok(synced.draft?.id === operation && synced.draft.status === 'synced', 'The original edit should finish and leave the queue.')
  const expectedDeliveries = fullOutage ? 1 : 2
  assert.equal(synced.draft.attempts, expectedDeliveries)
  assert.equal(deliveries.length, expectedDeliveries)
  if (!fullOutage) {
    assert.equal(synced.opens, saved.opens)
    assertRetried()
  }
  for (const { body, token, checkedOnline } of deliveries) {
    assert.ok(checkedOnline && token?.sub === owner.id && token.session_id === original.session_id && token.exp * 1000 > oldExpiry,
      'Every delivery should follow online authorization and use the renewed login.')
    let args
    try { args = JSON.parse(body) } catch { throw new Error('The local rename request should contain JSON.') }
    assert.ok(args?.p_actor === owner.id && args.p_workspace === pilot.workspace && args.p_task === pilot.task &&
      args.p_operation === operation && args.p_base === before.title_version && args.p_title === title,
      'Every delivery should retain the original scope, operation, base revision and title.')
  }
  assert.deepEqual(await taskState(), { title, title_version: version, receipts: 1 })
  const { rows } = await sql.query(
    'select result from editferry_private.rename_receipts where actor = $1 and operation = $2', [owner.id, operation],
  )
  assert.deepEqual(rows, [{ result: { status: 'synced', version } }])
  console.log(fullOutage
    ? 'PASS the original login renewed and authorized the original queued edit once, with one revision and one receipt'
    : 'PASS two deliveries after a lost response produced one revision, one receipt and the same title on a second client')
}
