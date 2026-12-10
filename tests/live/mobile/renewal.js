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

async function signIn(page, { email, pass }) {
  await page.waitForFunction(() => !!window.renewal)
  const signedIn = await page.evaluate((credentials) => window.renewal.signIn(credentials), { email, pass })
  assert.ok(signedIn, 'Could not sign in to the local fixture.')
}

export async function runMobileRenewal({
  account, seedTask, grantTask, browser, see, rename, taskState, expectLocalTitle,
  sql, pilot, jwtLifetime, renamePath, loseFirstReply, assertRetried,
}) {
  const owner = await account()
  const observer = await account()
  await seedTask(owner)
  await grantTask(observer, { rename: false })
  const [phone, peer] = await Promise.all([browser('device-a'), browser('device-b')])
  await signIn(peer.page, observer)
  const before = await taskState()
  await expectLocalTitle(peer.page, before.title, before.title_version)

  let taskOnline = true
  let checkedOnline = false
  const refreshRequests = []
  const deliveries = []
  phone.page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token')
      refreshRequests.push(Date.now())
  })
  phone.page.on('response', (response) => {
    if (new URL(response.url()).pathname === accessPath && response.ok()) checkedOnline = true
  })
  await phone.context.route((url) => /^\/(rest\/v1|powersync)\//.test(url.pathname), async (route) => {
    if (!taskOnline) return route.abort()
    const request = route.request()
    if (new URL(request.url()).pathname === renamePath) {
      const authorization = await request.headerValue('authorization')
      deliveries.push({
        body: request.postData(),
        token: authorization?.startsWith('Bearer ') ? claims(authorization.slice(7)) : null,
        checkedOnline,
      })
    }
    await route.continue()
  })
  const auth = () => phone.page.evaluate(() => window.renewal.auth())
  const task = () => phone.page.evaluate(() => window.renewal.task())
  const foreground = (active) => phone.page.evaluate((value) => window.renewal.setForeground(value), active)
  async function connect(online) {
    taskOnline = online
    await phone.page.evaluate((value) => window.renewal.setConnected(value), online)
  }
  await signIn(phone.page, owner)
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

  await connect(false)
  const title = 'Saved before automatic renewal'
  await rename(phone.page, title)
  await see(phone.page, pending)
  const saved = await task()
  const operation = saved.draft?.id
  assert.ok(operation && saved.draft.title === title && saved.draft.base === before.title_version &&
    saved.draft.status === 'pending' && saved.draft.attempts === 0 && saved.queued === 1,
  'The original rename should be pending with one queue entry and no delivery attempts.')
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

  await phone.page.getByText(locked, { exact: true }).waitFor({ timeout: jwtLifetime * 1000 })
  assert.ok(Date.now() >= oldExpiry, 'The verified lease should lock at its original expiry.')
  assert.equal(await phone.page.getByText(title, { exact: true }).count(), 0)
  assert.equal(await phone.page.getByLabel('Task title', { exact: true }).count(), 0)
  const expired = await task()
  assert.ok(expired.opens === saved.opens && expired.draft?.id === operation && expired.draft.status === 'pending' &&
    expired.draft.attempts === 0 && expired.queued === 1, 'Expiry should preserve the original queued edit in its scope.')
  assert.deepEqual(await taskState(), before)
  assert.equal(deliveries.length, 0, 'The pending edit should reach no rename endpoint before reconnect.')
  console.log('PASS the original lease expired naturally and hid the draft without deleting it or reaching PostgREST')

  checkedOnline = false
  loseFirstReply()
  await connect(true)
  const version = before.title_version + 1
  await Promise.all([expectLocalTitle(phone.page, title, version), expectLocalTitle(peer.page, title, version)])
  await phone.page.waitForFunction(async () => (await window.renewal.task()).queued === 0)
  const synced = await task()
  assert.ok(synced.opens === saved.opens && synced.lease.login === original.session_id && synced.lease.checked >= oldExpiry,
    'An online access check should renew the lease in the original scope and login.')
  assert.ok(synced.lease.until > Date.now() && synced.lease.until <= expiry((await auth()).current) &&
    synced.lease.until <= synced.lease.checked + pilot.windowMs, 'The new lease should remain bounded by the current session and offline window.')
  assert.ok(synced.draft?.id === operation && synced.draft.status === 'synced', 'The original edit should finish and leave the queue.')
  assert.equal(synced.draft.attempts, 2, 'The SDK should record its original upload and one retry.')
  assertRetried()
  assert.equal(deliveries.length, 2, 'The client should issue exactly two rename requests.')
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
  console.log('PASS two deliveries after a lost response produced one revision, one receipt and the same title on a second client')
}
