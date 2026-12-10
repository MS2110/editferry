import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { operations } from '../examples/shared/workflow.js'
import { PGlite } from '@electric-sql/pglite'
import { createTaskRpcOperations, databaseName, TaskSession } from 'editferry'

test('pilot SQL enforces the title projection, scope, revision and retry contract', async (t) => {
  const db = new PGlite()
  t.after(() => db.close())
  const actor = randomUUID(),
    stranger = randomUUID(),
    workspace = randomUUID(),
    task = randomUUID()
  await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;`)
  const migrations = new URL('../supabase/migrations/', import.meta.url)
  const titleDownloadMigration = '20261210141607_current_task_title_download.sql'
  for (const file of (await readdir(migrations)).sort()) {
    if (file === titleDownloadMigration) break
    await db.exec(await readFile(new URL(file, migrations), 'utf8'))
  }
  await db.query('insert into auth.users values ($1),($2)', [actor, stranger])
  await db.query(
    'insert into public.editferry_tasks (id,workspace_id,title,private_notes) values($1,$2,$3,$4)',
    [task, workspace, 'Open task', 'Restricted'],
  )
  await db.query(
    'insert into public.editferry_task_grants(workspace_id,task_id,user_id,read_title,rename_title) values($1,$2,$3,true,true)',
    [workspace, task, actor],
  )
  const titleSyncKey = async () => (await db.query('select title_sync_key from public.editferry_tasks')).rows[0].title_sync_key
  async function login(id) {
    await db.exec('set role authenticated')
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id])
  }
  async function access(id, space) {
    return (await db.query('select public.editferry_task_access($1,$2,$3) as allowed', [id, space, task]))
      .rows[0].allowed
  }
  async function rename(id, key, version, title) {
    return (
      await db.query('select public.editferry_rename_task($1,$2,$3,$4,$5,$6) as result', [
        id,
        workspace,
        task,
        key,
        version,
        title,
      ])
    ).rows[0].result
  }
  await login(actor)
  const previousOperation = randomUUID()
  const previousResult = { status: 'synced', version: 2 }
  assert.deepEqual(await rename(actor, previousOperation, 1, 'Title before upgrade'), previousResult)
  await db.exec('reset role')
  await db.exec(await readFile(new URL(titleDownloadMigration, migrations), 'utf8'))
  const initialKey = await titleSyncKey()
  assert.ok(initialKey, 'Existing task needs a sync key after the migration')
  assert.deepEqual((await db.query('select title, title_version, private_notes from public.editferry_tasks')).rows, [
    { title: 'Title before upgrade', title_version: 2, private_notes: 'Restricted' },
  ])
  await login(actor)
  assert.equal(await access(actor, workspace), true)
  assert.deepEqual(await rename(actor, previousOperation, 1, 'Title before upgrade'), previousResult)
  assert.equal(await access(actor, randomUUID()), false)
  await assert.rejects(db.query('select private_notes from public.editferry_tasks'), /permission denied/)
  await assert.rejects(db.query('select title_sync_key from public.editferry_tasks'), /permission denied/)
  await assert.rejects(db.query("update public.editferry_tasks set title='outside RPC'"), /permission denied/)
  const key = randomUUID()
  assert.deepEqual(await rename(actor, key, 2, 'New title'), { status: 'synced', version: 3 })
  assert.deepEqual(await rename(actor, key, 2, 'New title'), { status: 'synced', version: 3 })
  assert.equal((await rename(actor, key, 2, 'Changed payload')).status, 'rejected')
  assert.equal((await rename(actor, randomUUID(), 2, 'Concurrent')).status, 'conflict')
  assert.equal((await rename(actor, randomUUID(), 3, '  ')).status, 'rejected')
  assert.equal((await rename(actor, randomUUID(), 3, '🚲'.repeat(201))).status, 'rejected')
  await login(stranger)
  assert.equal(await access(stranger, workspace), false)
  assert.equal(await access(actor, workspace), false)
  assert.equal((await rename(actor, key, 2, 'New title')).status, 'denied')
  assert.equal((await db.query('select id,title from public.editferry_tasks')).rows.length, 0)
  await db.exec('reset role; update public.editferry_task_grants set read_title=false;')
  await login(actor)
  assert.equal(await access(actor, workspace), false)
  assert.equal((await rename(actor, key, 2, 'New title')).status, 'denied')
  await db.exec('reset role')
  const renamedKey = await titleSyncKey()
  assert.notEqual(renamedKey, initialKey)
  await db.exec("update public.editferry_tasks set private_notes = 'Other server data'")
  assert.equal(await titleSyncKey(), renamedKey)
  assert.deepEqual((await db.query('select title,title_version from public.editferry_tasks')).rows, [
    { title: 'New title', title_version: 3 },
  ])
  await db.exec('set role anon')
  await assert.rejects(access(actor, workspace), /permission denied/)
})

test('lease expires at its boundary and a clock before verification locks the cache', async () => {
  const scope = { project: 'example', actor: randomUUID(), workspace: randomUUID(), task: randomUUID() }
  let active = true
  const db = { database: { name: databaseName(scope) } }
  const session = new TaskSession({ db, scope, windowMs: 1000, isCurrent: () => active })
  const reader = (checked, until) => ({ getOptional: async () => ({ checked, until }) })
  const now = Date.now()
  const exp = Math.floor(now / 1000) + 3600
  const auth = {
    user: { last_sign_in_at: new Date(now - 1000).toISOString() },
    expires_at: exp,
    access_token:
      'fixture.' +
      Buffer.from(JSON.stringify({ session_id: randomUUID(), exp })).toString('base64url') +
      '.fixture',
  }
  assert.equal((await session.grant(reader(now, now + 60000), auth)).access, 'open')
  assert.equal((await session.grant(reader(now - 1000, now), auth)).access, 'locked')
  assert.equal((await session.grant(reader(now + 60000, now + 90000), auth)).access, 'locked')
  assert.equal((await session.grant(reader(0, 0), auth)).access, 'denied')
  for (const field of Object.keys(scope)) {
    const otherScope = { ...scope, [field]: randomUUID() }
    assert.notEqual(databaseName(scope), databaseName(otherScope))
    assert.throws(() => new TaskSession({ db, scope: otherScope, windowMs: 1000 }), /Open the database/)
  }
  active = false
  await assert.rejects(session.grant(reader(now, now + 60000), auth), /account or workspace changed/)
})

test('pilot access requires an explicit denial before removing the cache', async () => {
  const rpc = (data, status = 200) => ({
    rpc: () => ({ abortSignal: async () => ({ data, status, error: status !== 200 }) }),
  })
  for (const data of [null, 'false', { status: 'denied' }]) {
    await assert.rejects(operations.access(rpc(data), {}), /Unrecognized task access/)
  }
  assert.equal(await operations.access(rpc(false), {}), false)
  assert.equal(await operations.access(rpc(null, 403), {}), false)
  assert.equal(await operations.access(rpc(true), {}), true)
  await assert.rejects(operations.access(rpc(null, 503), {}), /Cannot verify/)
})

test('a refused rename checks read access before clearing a scope', async () => {
  const operations = createTaskRpcOperations({ access: 'read_title', rename: 'save_title' })
  const scope = { actor: randomUUID(), workspace: randomUUID(), task: randomUUID() }
  const operation = randomUUID()
  const edit = { base: 2, title: 'Review the plans' }
  const scopeArgs = { p_actor: scope.actor, p_workspace: scope.workspace, p_task: scope.task }
  for (const [access, expected] of [[true, 'rejected'], [false, 'denied'], [null, 'unavailable']]) {
    const calls = []
    const client = {
      rpc(name, args) {
        calls.push([name, args])
        return {
          abortSignal(signal) {
            assert.ok(signal instanceof AbortSignal)
            if (name === 'save_title') return { status: 403, error: {} }
            return access === null ? { status: 503, error: {} } : { status: 200, data: access }
          },
        }
      },
    }
    const outcome = operations.rename(client, scope, operation, edit)
    if (expected === 'unavailable') await assert.rejects(outcome, /Cannot verify/)
    else assert.deepEqual(await outcome, { status: expected })
    assert.deepEqual(calls, [
      ['save_title', { ...scopeArgs, p_operation: operation, p_base: edit.base, p_title: edit.title }],
      ['read_title', scopeArgs],
    ])
  }
})
