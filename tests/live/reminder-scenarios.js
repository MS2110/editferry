import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { reminderWebhook, reminderWorker, startReminderWorker } from '../../examples/server/reminder-delivery.js'

class FakeProvider {
  submissions = []
  effects = new Map()
  failSubmit = null
  failLookup = false

  async lookup(account, key) {
    if (this.failLookup) throw new Error('inconclusive lookup')
    return this.effects.get(account + '/' + key) ?? null
  }

  async submit(account, key, kind) {
    this.submissions.push({ account, key, kind })
    if (this.failSubmit === 'before') throw new Error('stopped before submission')
    const address = account + '/' + key
    if (!this.effects.has(address)) this.effects.set(address, { status: 'accepted' })
    if (this.failSubmit === 'after') throw new Error('stopped after submission')
    return this.effects.get(address)
  }
}

export async function reminderScenarios({ reminderEdge, origin, sql, client, unassigned, workspace, task, user, phone, desktop, see, rename, expectTitleDownload }) {
  const account = 'prototype-account'
  const otherAccount = 'different-workspace'
  const otherWorkspace = randomUUID()
  const runDue = async () => (await sql.query('select editferry_reminders.run_due() as count')).rows[0].count
  const readTask = async () => (await sql.query(
    'select title, title_version from public.editferry_tasks where id = $1', [task],
  )).rows[0]
  const deliveries = async () => (await sql.query(
    'select id, kind, status from editferry_reminders.deliveries order by accepted_at',
  )).rows
  const readStatus = async (viewer, space = workspace) => {
    const { data, error } = await viewer.rpc('editferry_task_delivery_status', { p_workspace: space, p_task: task })
    assert.ifError(error)
    return data.map(({ kind, status }) => [kind, status])
  }
  async function complete(operation, opts = {}) {
    const { data, error } = await client.rpc('editferry_complete_task', {
      p_actor: user.id, p_workspace: workspace, p_task: task, p_operation: operation,
      ...opts,
    })
    assert.ifError(error)
    return data
  }

  await sql.query('insert into editferry_reminders.accounts values ($1,$2),($3,$4)',
    [account, workspace, otherAccount, otherWorkspace])
  const before = await readTask()
  await see(phone.page, before.title)
  await phone.context.setOffline(true)
  await rename(phone.page, 'Offline proposal before reminder')
  await see(phone.page, 'Saved on this device')
  const completion = { operation: randomUUID(), status: 'device-pending' }
  await phone.page.evaluate((pending) => localStorage.setItem('test-completion', JSON.stringify(pending)), completion)
  assert.deepEqual(await deliveries(), [])

  await sql.query(
    `insert into editferry_reminders.schedules (workspace_id,task_id,account_id,due_at,reminder_title)
     values ($1,$2,$3,clock_timestamp() - interval '1 second','Reminder title')`,
    [workspace, task, account],
  )
  assert.equal(await runDue(), 1)
  const [reminder] = await deliveries()
  assert.equal(reminder.kind, 'reminder')
  assert.deepEqual(await readTask(), { title: 'Reminder title', title_version: before.title_version + 1 })
  await phone.context.setOffline(false)
  await see(phone.page, 'Needs attention')
  await see(phone.page, 'Current server title · Reminder title')
  await phone.page.getByRole('button', { name: 'Use server title' }).click()
  await see(phone.page, 'Reminder title')
  await expectTitleDownload(user, 'Reminder title', before.title_version + 1)
  console.log('PASS complete download after a scheduled title change')

  await phone.context.setOffline(true)
  await rename(phone.page, 'Rename after unrelated write')
  await see(phone.page, 'Saved on this device')
  await sql.query("update public.editferry_tasks set private_notes = 'Other server data' where id = $1", [task])
  assert.equal((await readTask()).title_version, before.title_version + 1)
  await phone.context.setOffline(false)
  await see(phone.page, 'Synced')
  await see(desktop.page, 'Rename after unrelated write')
  assert.deepEqual(await readTask(), { title: 'Rename after unrelated write', title_version: before.title_version + 2 })
  console.log('PASS scheduled function and database trigger cause a same-field conflict; an unrelated write permits replay')

  const pending = await phone.page.evaluate(() => JSON.parse(localStorage.getItem('test-completion')))
  assert.deepEqual(pending, completion)
  // Roll back an accepted request and prove neither completion nor delivery survives.
  await sql.query('begin')
  try {
    await sql.query('set local role authenticated')
    await sql.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.id })])
    const { rows } = await sql.query('select public.editferry_complete_task($1,$2,$3,$4) as outcome',
      [user.id, workspace, task, pending.operation])
    assert.equal(rows[0].outcome.status, 'server-accepted')
  } finally {
    await sql.query('rollback')
  }
  assert.deepEqual(await deliveries(), [reminder])

  const [accepted, retry] = await Promise.all([complete(pending.operation), complete(pending.operation)])
  assert.deepEqual(accepted, retry)
  await phone.page.evaluate(() => localStorage.removeItem('test-completion'))
  assert.equal(accepted.status, 'server-accepted')
  assert.equal(accepted.late, true)
  const { rows: [decision] } = await sql.query(
    `select completed_at = $1::timestamptz as stamped, completed_at >= reminder_decided_at as after_reminder
     from editferry_reminders.schedules where task_id = $2`, [accepted.decidedAt, task])
  assert.deepEqual(decision, { stamped: true, after_reminder: true })
  assert.equal(await runDue(), 0)
  const [sameReminder, completionJob] = await deliveries()
  assert.deepEqual(sameReminder, reminder)
  assert.equal(completionJob.kind, 'completion')
  assert.equal((await complete(randomUUID())).status, 'rejected')
  assert.equal((await complete(pending.operation, { p_actor: randomUUID() })).status, 'denied')
  console.log('PASS device-pending, atomic acceptance, late server decision and no reminder replay')

  const provider = new FakeProvider()
  const worker = () => reminderWorker({ db: sql, provider })
  const expireClaim = (id) => sql.query(
    "update editferry_reminders.deliveries set retry_at = '-infinity' where id = $1",
    [id],
  )
  provider.failSubmit = 'before'
  await assert.rejects(worker().deliverNext(), /stopped before/)
  assert.equal(provider.effects.size, 0)
  assert.deepEqual(await readStatus(client), [['completion', 'server-accepted'], ['reminder', 'ambiguous']])
  provider.failSubmit = null
  await expireClaim(reminder.id)
  provider.failLookup = true
  await assert.rejects(worker().deliverNext(), /inconclusive lookup/)
  assert.equal(provider.submissions.length, 1)
  provider.failLookup = false
  await expireClaim(reminder.id)
  assert.equal(await worker().deliverNext(), true)
  assert.deepEqual(provider.submissions.map(({ key }) => key), [reminder.id, reminder.id])

  provider.failSubmit = 'after'
  await assert.rejects(worker().deliverNext(), /stopped after/)
  assert.deepEqual(await readStatus(client), [['completion', 'ambiguous'], ['reminder', 'server-accepted']])
  provider.failSubmit = null
  assert.equal(await worker().deliverNext(), false) // The prior worker still owns its lease.
  await expireClaim(completionJob.id)
  assert.equal(await worker().deliverNext(), true)
  assert.deepEqual(provider.submissions.map(({ key }) => key), [reminder.id, reminder.id, completionJob.id])
  assert.equal(provider.effects.size, 2)
  console.log('PASS worker recovery before and after submission, stable keys and reconciliation before retry')

  const webhookSecret = reminderEdge?.secret ?? randomBytes(32)
  const handle = reminderEdge ? fetch : reminderWebhook({ db: sql, webhookSecret })
  const post = (event, signedBody = JSON.stringify(event)) => handle(new Request(origin + '/functions/v1/editferry-reminder-webhook', {
    method: 'POST',
    body: JSON.stringify(event),
    headers: { 'x-editferry-signature': createHmac('sha256', webhookSecret).update(signedBody).digest('hex') },
  }))
  const eventCount = async () => (await sql.query('select count(*)::int as n from editferry_reminders.events')).rows[0].n
  const delivered = { account, key: reminder.id, sequence: 2, status: 'delivered', id: 'reminder-delivered' }
  const delayed = { ...delivered, id: 'old-reminder-failure', sequence: 1, status: 'failed' }
  assert.equal((await post(delivered, JSON.stringify(delayed))).status, 401)
  assert.equal((await post({ ...delivered, account: 'unknown-account' })).status, 204)
  assert.equal((await post({ ...delivered, account: otherAccount })).status, 204)
  assert.equal(await eventCount(), 0)
  const forged = await client.rpc('editferry_record_reminder_event', {
    p_key: reminder.id, p_account: account, p_event: 'no-server-role', p_status: 'delivered', p_sequence: 99,
  })
  assert.ok(forged.status === 401 || forged.status === 403 || forged.status === 404)
  assert.equal(await eventCount(), 0)
  const duplicate = await Promise.all([post(delivered), post(delivered)])
  assert.deepEqual(duplicate.map(({ status }) => status), [204, 204])
  assert.equal(await eventCount(), 1)
  assert.equal((await post(delayed)).status, 204)
  assert.equal(await eventCount(), 2)

  const failed = { account, key: completionJob.id, sequence: 1, status: 'failed', id: 'completion-failed' }
  assert.equal((await post(failed)).status, 204)
  assert.deepEqual(await readStatus(client), [['completion', 'failed'], ['reminder', 'delivered']])

  // The fake provider advances while the webhook listener is asleep. On startup the worker
  // looks up the current outcome and uses the same event transaction as the webhook.
  const missed = { ...failed, sequence: 2, status: 'delivered', id: 'completion-delivered' }
  await phone.context.setOffline(true)
  provider.effects.set(account + '/' + completionJob.id, missed)
  const beforeStartup = provider.submissions.length
  await startReminderWorker({ db: sql, provider })
  await startReminderWorker({ db: sql, provider })
  assert.equal(provider.submissions.length, beforeStartup)
  assert.equal(await eventCount(), 4)
  await phone.context.setOffline(false)
  const recovered = await phone.page.evaluate(async ({ origin, workspace, task, token }) => {
    const response = await fetch(origin + '/rest/v1/rpc/editferry_task_delivery_status', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ p_workspace: workspace, p_task: task }),
    })
    if (!response.ok) throw new Error('Could not read delivery status after reconnect.')
    return response.json()
  }, { origin, workspace, task, token: user.token })
  assert.deepEqual(recovered.map(({ kind, status }) => [kind, status]),
    [['completion', 'delivered'], ['reminder', 'delivered']])
  for (const row of recovered) assert.deepEqual(Object.keys(row).sort(), ['accepted_at', 'kind', 'status'])
  assert.deepEqual(await readStatus(unassigned), [])
  assert.deepEqual(await readStatus(client, otherWorkspace), [])
  await expectTitleDownload(user, 'Rename after unrelated write', before.title_version + 2)
  await sql.query('update public.editferry_task_grants set read_title = false where user_id = $1', [user.id])
  assert.deepEqual(await readStatus(client), [])
  assert.equal((await complete(pending.operation)).status, 'denied')
  console.log('PASS signed webhook retries, delayed and unknown accounts, missed-event startup and scoped read')
}
