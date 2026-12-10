import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { databaseName, TaskSession } from 'editferry'

test('pilot SQL enforces the title projection, scope, revision and retry contract', async (t) => {
  const db = new PGlite()
  t.after(() => db.close())
  const actor = randomUUID(),
    stranger = randomUUID(),
    workspace = randomUUID(),
    task = randomUUID()
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;`)
  await db.exec(
    await readFile(
      new URL('../supabase/migrations/20261210095940_task_title_pilot.sql', import.meta.url),
      'utf8',
    ),
  )
  await db.query('insert into auth.users values ($1),($2)', [actor, stranger])
  await db.query(
    'insert into public.editferry_tasks (id,workspace_id,title,private_notes) values($1,$2,$3,$4)',
    [task, workspace, 'Open task', 'Restricted'],
  )
  await db.query(
    'insert into public.editferry_task_grants(workspace_id,task_id,user_id,read_title,rename_title) values($1,$2,$3,true,true)',
    [workspace, task, actor],
  )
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
  assert.equal(await access(actor, workspace), true)
  assert.equal(await access(actor, randomUUID()), false)
  await assert.rejects(db.query('select private_notes from public.editferry_tasks'), /permission denied/)
  await assert.rejects(db.query("update public.editferry_tasks set title='outside RPC'"), /permission denied/)
  const key = randomUUID()
  assert.deepEqual(await rename(actor, key, 1, 'New title'), { status: 'synced', version: 2 })
  assert.deepEqual(await rename(actor, key, 1, 'New title'), { status: 'synced', version: 2 })
  assert.equal((await rename(actor, key, 1, 'Changed payload')).status, 'rejected')
  assert.equal((await rename(actor, randomUUID(), 1, 'Concurrent')).status, 'conflict')
  assert.equal((await rename(actor, randomUUID(), 2, '  ')).status, 'rejected')
  await login(stranger)
  assert.equal(await access(stranger, workspace), false)
  assert.equal(await access(actor, workspace), false)
  assert.equal((await rename(actor, key, 1, 'New title')).status, 'denied')
  assert.equal((await db.query('select id,title from public.editferry_tasks')).rows.length, 0)
  await db.exec('reset role; update public.editferry_task_grants set read_title=false;')
  await login(actor)
  assert.equal(await access(actor, workspace), false)
  assert.equal((await rename(actor, key, 1, 'New title')).status, 'denied')
  await db.exec('reset role')
  assert.deepEqual((await db.query('select title,title_version from public.editferry_tasks')).rows, [
    { title: 'New title', title_version: 2 },
  ])
  await db.exec('set role anon')
  await assert.rejects(access(actor, workspace), /permission denied/)
})

test('lease expires at its boundary and a clock before verification locks the cache', async () => {
  const scope = { project: 'example', actor: randomUUID(), workspace: randomUUID(), task: randomUUID() }
  let active = true
  const session = new TaskSession({ scope, windowMs: 1000, isCurrent: () => active })
  const reader = (checked, until) => ({ getOptional: async () => ({ checked, until }) })
  const now = Date.now()
  assert.equal((await session.grant(reader(now, now + 60000))).access, 'open')
  assert.equal((await session.grant(reader(now - 1000, now))).access, 'locked')
  assert.equal((await session.grant(reader(now + 60000, now + 90000))).access, 'locked')
  assert.equal((await session.grant(reader(0, 0))).access, 'denied')
  for (const field of Object.keys(scope)) {
    assert.notEqual(databaseName(scope), databaseName({ ...scope, [field]: randomUUID() }))
  }
  active = false
  await assert.rejects(session.grant(reader(now, now + 60000)), /account or workspace changed/)
})
