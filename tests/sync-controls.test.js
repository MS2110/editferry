import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { databaseName, SyncRollout, TaskSession, taskSchema } from 'editferry'

function token(claims = { session_id: randomUUID(), exp: Math.floor(Date.now() / 1000) + 300 }) {
  return 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture'
}

// SQLite owns the file and transactions. Stand in for PowerSync's delivery and server replies.
function device(t) {
  const dir = mkdtempSync(join(tmpdir(), 'editferry-control-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const scope = {
    project: 'private-project.example',
    actor: randomUUID(),
    workspace: randomUUID(),
    task: randomUUID(),
  }
  const session = {
    user: { id: scope.actor, last_sign_in_at: new Date().toISOString() },
    access_token: token(),
    expires_at: Math.floor(Date.now() / 1000) + 300,
  }
  const client = { auth: { getSession: async () => ({ data: { session } }) } }
  const receipts = new Map()
  const host = {
    scope,
    session,
    receipts,
    policy: { enabled: true, revision: 1 },
    online: true,
    allowed: true,
    readPolicy: async () => {
      if (!host.online) throw new Error(scope.project)
      return host.policy
    },
    access: async () => {
      if (!host.online) throw new Error(scope.actor)
      return host.allowed
    },
    rename: async (_client, _scope, id) => {
      if (!receipts.has(id)) receipts.set(id, { status: 'synced', version: 2 })
      return receipts.get(id)
    },
    open(rollout) {
      const file = new DatabaseSync(join(dir, 'device.sqlite'))
      file.function('uuid', () => randomUUID())
      for (const table of taskSchema.toJSON().tables) {
        const fields = table.columns.map((c) => c.name + ' ' + c.type)
        file.exec(
          'create table if not exists ' + table.name + ' (id text primary key, ' + fields.join(', ') + ')',
        )
      }
      file
        .prepare('insert or ignore into editferry_tasks values (?, ?, 1)')
        .run(scope.task, 'Private server title')
      file.exec('create temp view ps_crud as select rowid as id from renames')
      const db = {
        database: { name: databaseName(scope) },
        execute: async (sql, args = []) => file.prepare(sql).run(...args),
        getOptional: async (sql, args = []) => file.prepare(sql).get(...args),
        get: async (sql) => file.prepare(sql).get(),
        readTransaction: (fn) => fn(db),
        async writeTransaction(fn) {
          file.exec('begin')
          try {
            const result = await fn(db)
            file.exec('commit')
            return result
          } catch (error) {
            file.exec('rollback')
            throw error
          }
        },
        async getNextCrudTransaction() {
          const edit = file.prepare('select * from renames limit 1').get()
          if (!edit) return null
          const opData = { base: edit.base, title: edit.title, contract: edit.contract }
          return {
            crud: [
              {
                table: 'renames',
                op: 'PUT',
                id: edit.id,
                opData,
                toJSON: () => ({ type: 'PUT', id: edit.id, data: opData }),
              },
            ],
            complete: () => db.execute('delete from renames where id = ?', [edit.id]),
          }
        },
        async connect(options) {
          host.deliver = options.upload
        },
        disconnectAndClear: async () => file.exec('delete from renames; delete from editferry_tasks'),
        close: async () => file.close(),
      }
      return new TaskSession({
        db,
        client,
        scope,
        operations: host,
        rollout,
        maxTitleLength: host.maxTitleLength,
        windowMs: 60_000,
        isCurrent: () => true,
      })
    },
  }
  return host
}

test('renewal caps the lease by both sessions observed during the access check', async (t) => {
  const now = 1_800_000_000
  t.mock.timers.enable({ apis: ['Date'], now: now * 1000 })
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  const login = randomUUID()
  function rotate(tokenLifetime, sessionLifetime) {
    host.session.access_token = token({ session_id: login, exp: now + tokenLifetime })
    host.session.expires_at = now + sessionLifetime
  }
  for (const [before, after, lifetime] of [
    [[10, 90], [80, 90], 10],
    [[80, 90], [20, 90], 20],
    [[80, 30], [80, 90], 30],
    [[80, 90], [80, 40], 40],
    [[80, 90], [80, 90], 60], // offline window
  ]) {
    rotate(...before)
    host.access = async () => { rotate(...after); return true }
    await task.refresh()
    const lease = await task.db.get('select until from access')
    assert.equal(lease.until, (now + lifetime) * 1000)
    assert.equal((await task.snapshot()).expiresAt, lease.until)
  }
})

test('a shorter current token bounds offline reads, saves and replay at its exact expiry', async (t) => {
  const now = 1_800_000_000
  t.mock.timers.enable({ apis: ['Date'], now: now * 1000 })
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  const login = randomUUID()
  host.session.access_token = token({ session_id: login, exp: now + 90 })
  await task.refresh()
  host.session.access_token = token({ session_id: login, exp: now + 5 })
  const boundary = (now + 5) * 1000
  t.mock.timers.setTime(boundary - 1)
  assert.equal((await task.snapshot()).expiresAt, boundary)
  await task.save('Queued before expiry', 1)
  t.mock.timers.setTime(boundary)
  assert.deepEqual(await task.snapshot(), { access: 'locked' })
  assert.equal((await task.syncStatus()).access, 'locked')
  await assert.rejects(task.save('Too late', 1), /verify access/)
  await assert.rejects(task.upload(), /renew this session/)
  assert.equal(host.receipts.size, 0)
  assert.equal((await task.db.get('select attempts from draft')).attempts, 0)
})

test('invalid or missing expiry locks the cache and cannot renew a lease', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  const login = randomUUID()
  const future = host.session.expires_at
  const valid = token({ session_id: login, exp: future })
  host.session.access_token = valid
  await task.refresh()
  for (const field of ['exp', 'expires_at']) {
    for (const value of [undefined, null, String(future), [future], Number.MAX_SAFE_INTEGER]) {
      host.session.access_token = field === 'exp' ? token({ session_id: login, exp: value }) : valid
      host.session.expires_at = field === 'expires_at' ? value : future
      assert.deepEqual(await task.snapshot(), { access: 'locked' })
      await assert.rejects(task.save('Cannot save', 1), /verify access/)
      await assert.rejects(task.refresh(), /renew this session/)
    }
  }
  host.allowed = false
  await task.refresh()
  assert.equal((await task.snapshot()).access, 'denied')
})

test('title limit must be a positive safe integer', (t) => {
  const { scope } = device(t)
  const db = { database: { name: databaseName(scope) } }
  for (const maxTitleLength of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '500', null]) {
    assert.throws(() => new TaskSession({ db, scope, windowMs: 1000, maxTitleLength }), /maxTitleLength/)
  }
})

for (const limit of [200, 500]) {
  test(`save and authorized replay after restart at the ${limit}-code-point limit`, async (t) => {
    const host = device(t)
    if (limit !== 200) host.maxTitleLength = limit
    // Each bicycle is one code point; the decomposed accented letter is two.
    const title = '🚲'.repeat(limit - 2) + 'e\u0301'
    const task = host.open()
    await task.refresh()
    host.online = false
    for (const invalid of ['   ', title + 'a']) {
      await assert.rejects(task.save(invalid, 1), { message: `Enter a title of 1 to ${limit} characters.` })
    }
    assert.equal(await task.db.getNextCrudTransaction(), null)
    await task.save(' ' + title + ' ', 1)
    const { operationId } = await task.syncStatus()
    await task.close()

    const reopened = host.open()
    t.after(() => reopened.close())
    const draft = await reopened.snapshot()
    assert.equal(draft.status, 'pending')
    assert.equal(draft.title, title)
    host.online = true
    await reopened.refresh()
    const calls = []
    host.access = async () => { calls.push('access'); return true }
    host.rename = async (_client, scope, id, edit) => {
      calls.push({ scope, id, edit })
      return { status: 'synced', version: 2 }
    }
    await host.deliver()
    assert.deepEqual(calls, ['access', { scope: host.scope, id: operationId, edit: { base: 1, title } }])
    assert.equal((await reopened.syncStatus()).state, 'synced')
    assert.equal(await reopened.db.getNextCrudTransaction(), null)
  })
}

test('a stricter title limit keeps the original operation and draft for review', async (t) => {
  const host = device(t)
  host.maxTitleLength = 500
  const task = host.open()
  await task.refresh()
  const title = '🚲'.repeat(201)
  await task.save(title, 1)
  const [edit] = (await task.db.getNextCrudTransaction()).crud
  const original = edit.toJSON()
  await task.close()

  host.maxTitleLength = 200
  const reopened = host.open()
  t.after(() => reopened.close())
  await reopened.refresh()
  await host.deliver()
  const status = await reopened.syncStatus()
  assert.equal(status.state, 'incompatible')
  assert.equal(status.operationId, original.id)
  assert.equal(status.attempts, 0)
  assert.equal(host.receipts.size, 0)
  assert.equal((await reopened.snapshot()).title, title)
  const retained = await reopened.db.get('select original from draft')
  assert.deepEqual(JSON.parse(retained.original), original)
  assert.equal(await reopened.db.getNextCrudTransaction(), null)
  await reopened.save('Review route', 1)
  assert.notEqual((await reopened.syncStatus()).operationId, original.id)
})

// Hold only the startup marker read. Other calls can inspect storage while refresh is in flight.
function holdStartup(task) {
  const ready = Promise.withResolvers()
  const read = task.db.getOptional
  task.db.ready = false
  task.db.getOptional = async (...args) => {
    task.db.getOptional = read
    await ready.promise
    task.db.ready = true
    return read(...args)
  }
  return ready
}

test('overlapping refreshes share one early RPC and wait for SQLite before opening the task', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  const ready = holdStartup(task)
  let calls = 0
  host.access = async () => { calls++; return true }
  const first = task.refresh()
  const second = task.refresh()
  try {
    await new Promise(setImmediate)
    assert.equal(calls, 1)
    assert.equal((await task.snapshot()).access, 'locked')
    await assert.rejects(task.save('Too early', 1), /verify access/)
    assert.equal(host.deliver, undefined)
  } finally {
    ready.resolve()
    await Promise.all([first, second])
  }
  assert.equal((await task.snapshot()).title, 'Private server title')
  assert.equal(calls, 1)
  assert.equal(host.receipts.size, 0)
})

test('a confirmed startup denial immediately hides a previously valid cached title', async (t) => {
  const host = device(t)
  const original = host.open()
  await original.refresh()
  await original.save('Pending before restart', 1)
  await original.close()
  const task = host.open()
  t.after(() => task.close())
  const ready = holdStartup(task)
  host.access = async () => false
  const checking = task.refresh()
  try {
    await new Promise(setImmediate)
    assert.equal((await task.snapshot()).access, 'denied')
    await assert.rejects(task.save('Too late', 1), /verify access/)
  } finally {
    ready.resolve()
    await checking
  }
  assert.equal(await task.db.getNextCrudTransaction(), null)
  assert.equal(host.receipts.size, 0)
})

test('SQLite startup failure still locks a denied scope and retries a failed marker write', async (t) => {
  const host = device(t)
  const original = host.open()
  await original.refresh()
  await original.save('Queued before restart', 1)
  await original.close()
  const task = host.open()
  t.after(() => task.close())
  const ready = holdStartup(task)
  const write = task.db.writeTransaction
  task.db.writeTransaction = async () => { throw Error('marker write failed') }
  const reply = Promise.withResolvers()
  host.access = () => reply.promise
  const checking = task.refresh()
  ready.reject(Error('SQLite startup failed'))
  await new Promise(setImmediate)
  reply.resolve(false)
  await assert.rejects(checking, /marker write failed/)
  assert.equal((await task.snapshot()).access, 'denied')
  assert.equal(task.mustMarkDenial, true)
  task.db.writeTransaction = write
  host.access = async () => true
  await task.refresh()
  assert.equal((await task.snapshot()).status, 'loading')
  assert.equal(await task.db.getNextCrudTransaction(), null)
  assert.equal(host.receipts.size, 0)
})

test('a late denial for an old login leaves its pending edit intact after a login switch', async (t) => {
  const host = device(t)
  const original = host.open()
  await original.refresh()
  await original.save('Pending in the first login', 1)
  await original.close()
  const task = host.open()
  t.after(() => task.close())
  const ready = holdStartup(task)
  const requested = Promise.withResolvers()
  const reply = Promise.withResolvers()
  host.access = () => {
    requested.resolve()
    return reply.promise
  }
  const checked = assert.rejects(task.refresh(), /login changed/)
  await requested.promise
  const originalToken = host.session.access_token
  host.session.access_token = token()
  reply.resolve(false)
  ready.resolve()
  await checked
  assert.equal((await task.snapshot()).access, 'locked')
  host.session.access_token = originalToken
  const saved = await task.snapshot()
  assert.equal(saved.title, 'Pending in the first login')
  assert.equal(saved.status, 'pending')
  assert.equal(host.receipts.size, 0)
})

test('a persisted marker requires a new access check after the engine clear', async (t) => {
  const host = device(t)
  const original = host.open()
  await original.refresh()
  await original.save('Discard this queued title', 1)
  await original.setDenied()
  await original.close()
  const task = host.open()
  t.after(() => task.close())
  const ready = holdStartup(task)
  const events = []
  const clear = task.db.disconnectAndClear
  task.db.disconnectAndClear = async () => { await clear(); events.push('cleared') }
  host.access = async () => {
    events.push('access')
    return events.length === 1
  }
  const checking = task.refresh()
  try {
    await new Promise(setImmediate)
    assert.deepEqual(events, ['access'])
    assert.equal((await task.snapshot()).access, 'denied')
  } finally {
    ready.resolve()
    await checking
  }
  assert.deepEqual(events, ['access', 'cleared', 'access'])
  assert.equal((await task.snapshot()).access, 'denied')
  assert.equal(await task.db.getNextCrudTransaction(), null)
  assert.equal(host.receipts.size, 0)
})

test('startup checks the login and the original token expiry again at the join', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  let ready = holdStartup(task)
  let checking = task.refresh()
  await new Promise(setImmediate)
  host.session.access_token = token()
  ready.resolve()
  await assert.rejects(checking, /login changed/)
  host.session.expires_at = Math.floor(Date.now() / 1000)
  ready = holdStartup(task)
  checking = task.refresh()
  await new Promise(setImmediate)
  host.session.expires_at += 300
  ready.resolve()
  await assert.rejects(checking, /renew this session/)
  assert.equal((await task.snapshot()).access, 'locked')
  assert.equal(host.deliver, undefined)
})

test('a concurrent denial supersedes an earlier startup grant even when the marker is cleared', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  const ready = holdStartup(task)
  const checking = task.refresh()
  await new Promise(setImmediate)
  await task.setDenied()
  ready.resolve()
  await checking
  assert.equal((await task.snapshot()).access, 'denied')
  assert.equal(host.deliver, undefined)
})

test('rollout-controlled startup checks access only after cleanup and flag refresh', async (t) => {
  const host = device(t)
  const events = []
  const task = host.open(new SyncRollout({ readPolicy: async () => {
    events.push('rollout')
    return host.policy
  } }))
  t.after(() => task.close())
  const ready = holdStartup(task)
  host.access = async () => { events.push('access'); return true }
  const checking = task.refresh()
  try {
    await new Promise(setImmediate)
    assert.deepEqual(events, [])
  } finally {
    ready.resolve()
    await checking
  }
  assert.deepEqual(events, ['rollout', 'access'])
  assert.equal((await task.snapshot()).editing, 'enabled')
})

test('closing a task removes its database and rollout listeners', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  const task = host.open(rollout)
  let changed, removals = 0, calls = 0
  task.db.onChangeWithCallback = ({ onChange }) => {
    changed = onChange
    return () => { removals++ }
  }
  const stop = task.onSnapshotChange(() => { calls++ })
  changed()
  rollout.update({ enabled: true, revision: 1 })
  assert.equal(calls, 2)
  await task.close()
  stop()
  rollout.update({ enabled: false, revision: 2 })
  changed()
  assert.equal(calls, 2)
  assert.equal(removals, 1)
})

test('device learns about a pause on reconnect and keeps its queued edit across restart', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  let task = host.open(rollout)
  await task.refresh()
  host.online = false
  await task.save('Private proposal', 1)
  const pending = await task.syncStatus()
  assert.equal(pending.state, 'pending')
  assert.ok(pending.pendingSince > 0)
  host.policy = { enabled: false, revision: 2 }
  await assert.rejects(host.deliver())
  assert.equal((await task.syncStatus()).failure, 'rollout-check')
  host.online = true
  await assert.rejects(host.deliver())
  assert.equal(host.receipts.size, 0)
  await task.close()

  const resumed = new SyncRollout({ cached: rollout.policy, readPolicy: host.readPolicy })
  task = host.open(resumed)
  t.after(() => task.close())
  assert.equal((await task.syncStatus()).operationId, pending.operationId)
  assert.equal((await task.snapshot()).editing, 'paused')
  await assert.rejects(task.save('Another edit', 1), /paused/)
  resumed.update((host.policy = { enabled: true, revision: 3 }))
  assert.equal((await task.snapshot()).editing, 'check-required')
  await assert.rejects(task.save('Another edit', 1), /verify access/)
  await task.refresh()
  await host.deliver()
  const done = await task.syncStatus()
  assert.equal(done.operationId, pending.operationId)
  assert.equal(done.state, 'synced')
  assert.equal(done.attempts, 1)
  assert.ok(done.lastSyncedAt >= pending.pendingSince)
  assert.ok(host.receipts.has(done.operationId))
})

test('pause during an access request prevents dispatch even if resumed before the reply', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  const task = host.open(rollout)
  t.after(() => task.close())
  await task.refresh()
  await task.save('Private proposal', 1)
  const entered = Promise.withResolvers()
  const reply = Promise.withResolvers()
  host.access = () => {
    entered.resolve()
    return reply.promise
  }
  const sending = host.deliver()
  await entered.promise
  rollout.update({ enabled: false, revision: 2 })
  rollout.update((host.policy = { enabled: true, revision: 3 }))
  reply.resolve(true)
  await assert.rejects(sending)
  assert.equal(host.receipts.size, 0)
  assert.equal((await task.syncStatus()).editing, 'check-required')
})

test('pause during a rename preserves the original operation for receipt replay', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  const task = host.open(rollout)
  t.after(() => task.close())
  await task.refresh()
  await task.save('Private proposal', 1)
  const entered = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const apply = host.rename
  host.rename = async (...args) => {
    const result = await apply(...args)
    entered.resolve()
    await reply.promise
    return result
  }
  const sending = host.deliver()
  await entered.promise
  rollout.update((host.policy = { enabled: false, revision: 2 }))
  reply.resolve()
  await assert.rejects(sending)
  const pending = await task.syncStatus()
  assert.equal(pending.state, 'pending')
  assert.equal(pending.attempts, 1)
  rollout.update((host.policy = { enabled: true, revision: 3 }))
  await task.refresh()
  await host.deliver()
  assert.deepEqual([...host.receipts.keys()], [pending.operationId])
  assert.equal((await task.syncStatus()).attempts, 2)
  assert.equal(await task.db.getNextCrudTransaction(), null)
})

test('revocation on resume purges data before any rename and hides support metadata', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  const task = host.open(rollout)
  t.after(() => task.close())
  await task.refresh()
  await task.save('Private proposal', 1)
  rollout.update((host.policy = { enabled: false, revision: 2 }))
  host.allowed = false
  rollout.update((host.policy = { enabled: true, revision: 3 }))
  await task.refresh()
  assert.deepEqual(await task.syncStatus(), { access: 'denied', editing: 'check-required', failure: null })
  assert.equal(await task.db.getNextCrudTransaction(), null)
  assert.equal(host.receipts.size, 0)
})

test('default callers keep their workflow and support status contains only known fields', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  await task.refresh()
  assert.equal('editing' in (await task.snapshot()), false)
  await task.save('Private proposal', 1)
  host.rename = async () => {
    throw new Error('Private proposal ' + host.scope.actor)
  }
  await assert.rejects(host.deliver(), { message: 'The queued edit could not be uploaded.' })
  const status = await task.syncStatus()
  assert.deepEqual(status, {
    access: 'open',
    editing: 'enabled',
    failure: 'upload',
    state: 'pending',
    attempts: 1,
    pendingSince: status.pendingSince,
    operationId: status.operationId,
    lastSyncedAt: null,
  })
  assert.match(status.operationId, /^[0-9a-f-]{36}$/)
  assert.ok(Number.isSafeInteger(status.pendingSince))
  for (const value of [...Object.values(host.scope), 'Private', 'fixture-only', 'restricted'])
    assert.ok(!JSON.stringify(status).includes(value))
  host.rename = async () => ({ status: 'conflict', version: 2, restricted: host.scope })
  await host.deliver()
  assert.equal((await task.syncStatus()).state, 'conflict')
  await task.discard()
  assert.equal((await task.syncStatus()).state, 'idle')
})

test('older pending rows can be retried and locked scopes hide their support details', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  await task.refresh()
  await task.save('Pending before upgrade', 1)
  await task.db.execute('update draft set queued_at = null, attempts = null')
  assert.equal((await task.syncStatus()).pendingSince, null)
  await task.db.execute('update access set until = ?', [Date.now() - 1])
  assert.deepEqual(await task.syncStatus(), { access: 'locked', editing: 'enabled', failure: null })
  await task.refresh()
  host.rename = async () => ({ status: 'rejected' })
  await host.deliver()
  const rejected = await task.syncStatus()
  assert.equal(rejected.state, 'rejected')
  assert.equal(rejected.attempts, 1)
})

test('cohorts are independent and an older flag response cannot undo a pause', async () => {
  const delayed = Promise.withResolvers()
  const one = new SyncRollout({ readPolicy: () => delayed.promise, cached: { enabled: true, revision: 1 } })
  const other = new SyncRollout({ readPolicy: async () => ({ enabled: true, revision: 1 }) })
  const checking = one.refresh()
  one.update({ enabled: false, revision: 2 })
  delayed.resolve({ enabled: true, revision: 1 })
  assert.deepEqual(await checking, { enabled: false, revision: 2 })
  assert.deepEqual(await other.refresh(), { enabled: true, revision: 1 })
  assert.throws(() => one.update({ enabled: true, revision: 2 }), /revision/)
})

test('a pause before the save transaction commits rolls back the draft and queue together', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  const task = host.open(rollout)
  t.after(() => task.close())
  await task.refresh()
  const execute = task.db.execute
  task.db.execute = async (sql, args) => {
    const result = await execute(sql, args)
    if (sql.startsWith('INSERT INTO renames')) rollout.update({ enabled: false, revision: 2 })
    return result
  }
  await assert.rejects(task.save('Private proposal', 1), /paused/)
  assert.equal((await task.syncStatus()).state, 'idle')
  assert.equal(await task.db.getNextCrudTransaction(), null)
})

test('retry renews the attempt budget for the same operation only under a verified rollout', async (t) => {
  const host = device(t)
  const rollout = new SyncRollout({ readPolicy: host.readPolicy })
  const task = host.open(rollout)
  t.after(() => task.close())
  await task.refresh()
  await task.save('Private proposal', 1)
  const pending = await task.syncStatus()
  const ids = []
  host.rename = async (_client, _scope, id) => {
    ids.push(id)
    return { status: 'rejected', version: 'malformed' }
  }
  for (let count = 1; count <= 5; count++) {
    await assert.rejects(host.deliver())
    assert.equal((await task.syncStatus()).attempts, count)
  }
  await host.deliver()
  const stopped = await task.syncStatus()
  assert.equal(stopped.state, 'paused')
  assert.equal(stopped.attempts, 5)
  rollout.update((host.policy = { enabled: false, revision: 2 }))
  await assert.rejects(task.retry(), /paused/)
  rollout.update((host.policy = { enabled: true, revision: 3 }))
  await assert.rejects(task.retry(), /verify access/)
  assert.equal(await task.db.getNextCrudTransaction(), null)
  await task.refresh()
  await task.retry()
  host.rename = async (_client, _scope, id) => {
    ids.push(id)
    return { status: 'synced', version: 2 }
  }
  await host.deliver()
  assert.deepEqual(ids, Array(6).fill(pending.operationId))
  const done = await task.syncStatus()
  assert.equal(done.attempts, 6)
  assert.equal(done.state, 'synced')
})

test('incompatible edits have a truthful support state and expose no details to a new login', async (t) => {
  const host = device(t)
  const task = host.open()
  t.after(() => task.close())
  await task.refresh()
  await task.save('Private proposal', 1)
  await task.db.execute('update renames set contract = 2')
  await host.deliver()
  const status = await task.syncStatus()
  assert.equal(status.state, 'incompatible')
  assert.equal(status.attempts, 0)
  assert.equal(host.receipts.size, 0)
  host.session.access_token = token()
  const locked = { access: 'locked', editing: 'enabled', failure: null }
  assert.deepEqual(await task.syncStatus(), locked)
  await assert.rejects(task.discard(), /verify access/)
  await task.refresh()
  assert.equal((await task.syncStatus()).operationId, status.operationId)
  host.session.access_token = 'invalid'
  assert.deepEqual(await task.syncStatus(), locked)
})

for (const stage of ['access', 'rename']) {
  test('denial during a rollout pause at ' + stage + ' purges before regrant', async (t) => {
    const host = device(t)
    const rollout = new SyncRollout({ readPolicy: host.readPolicy })
    const task = host.open(rollout)
    t.after(() => task.close())
    await task.refresh()
    await task.save('Accepted proposal', 1)
    await host.deliver()
    await task.db.execute('update editferry_tasks set title_version = 2')
    await task.save('Pending proposal', 2)
    const entered = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const original = host[stage]
    host[stage] = () => {
      entered.resolve()
      return reply.promise
    }
    const delivery = host.deliver()
    await entered.promise
    rollout.update((host.policy = { enabled: false, revision: 2 }))
    reply.resolve(stage === 'access' ? false : { status: 'denied' })
    await assert.rejects(delivery)
    assert.deepEqual(await task.syncStatus(), { access: 'denied', editing: 'paused', failure: null })
    host[stage] = original
    rollout.update((host.policy = { enabled: true, revision: 3 }))
    await task.refresh()
    assert.equal(await task.db.getNextCrudTransaction(), null)
    const clean = await task.syncStatus()
    assert.equal(clean.state, 'idle')
    assert.equal(clean.lastSyncedAt, null)
    assert.equal(clean.operationId, null)
  })
}
