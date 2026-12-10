import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'

export async function startRenameEdge({ root, freePort, child, ready, origin, publicKey }) {
  const port = await freePort()
  const upstream = new URL(origin)
  const listen = upstream.hostname + ':' + port
  const edge = child(
    process.env.EDITFERRY_DENO_BIN || 'deno',
    [
      'serve',
      '--host=' + upstream.hostname,
      '--port=' + port,
      '--allow-net=' + upstream.host + ',' + listen,
      '--allow-env=SUPABASE_URL,SUPABASE_PUBLISHABLE_KEYS,SUPABASE_ANON_KEY',
      path.join(root, 'supabase/functions/editferry-rename-task/index.ts'),
    ],
    { SUPABASE_URL: origin, SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: publicKey }) },
  )
  await ready('Rename Edge Function', 'http://' + listen + '/editferry-rename-task', edge, {
    method: 'OPTIONS',
  })
  return port
}

export async function checkEdgeRename({ origin, publicKey, sql, account }) {
  const [user, other] = await Promise.all([account(), account()])
  const workspace = randomUUID()
  const task = randomUUID()
  const edit = {
    version: 1,
    p_actor: user.id,
    p_workspace: workspace,
    p_task: task,
    p_operation: randomUUID(),
    p_base: 1,
    p_title: 'Accepted through the function',
  }
  await sql.query('INSERT INTO public.editferry_tasks (id, workspace_id, title) VALUES ($1, $2, $3)', [
    task, workspace, 'Before the Edge Function',
  ])
  for (const who of [user, other]) {
    await sql.query(
      'INSERT INTO public.editferry_task_grants (task_id, workspace_id, user_id, read_title, rename_title) VALUES ($1, $2, $3, true, true)',
      [task, workspace, who.id],
    )
  }

  function invoke(payload, token) {
    const headers = { apikey: publicKey, 'content-type': 'application/json' }
    if (token) headers.authorization = 'Bearer ' + token
    return fetch(origin + '/functions/v1/editferry-rename-task', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
  }
  async function outcome(payload, token) {
    const response = await invoke(payload, token)
    assert.equal(response.status, 200)
    return response.json()
  }

  assert.equal((await invoke(edit)).status, 401)
  assert.equal((await invoke(edit, 'invalid-token')).status, 401)
  assert.deepEqual(await outcome(edit, other.token), { status: 'denied' })
  assert.deepEqual(await outcome({ ...edit, p_workspace: randomUUID() }, user.token), { status: 'denied' })
  assert.deepEqual(await outcome({ ...edit, version: 2 }, user.token), { status: 'rejected' })

  const accepted = { status: 'synced', version: 2 }
  const duplicate = await Promise.all([outcome(edit, user.token), outcome(edit, user.token)])
  assert.deepEqual(duplicate, [accepted, accepted])
  const client = createClient(origin, publicKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await client.auth.signInWithPassword({ email: user.email, password: user.pass })
  assert.ok(!error && data.session, 'Could not open a fresh session for the original actor.')
  const freshToken = data.session.access_token
  assert.ok(freshToken !== user.token, 'The replay should use a different session token.')
  assert.deepEqual(await outcome(edit, freshToken), accepted)
  assert.deepEqual(await outcome({ ...edit, p_title: 'Different payload' }, freshToken), { status: 'rejected' })

  // The direct RPC and Edge Function share the receipt namespace and transaction.
  const { version, ...rpcArgs } = edit
  const replay = await client.rpc('editferry_rename_task', rpcArgs)
  assert.equal(replay.status, 200)
  assert.deepEqual(replay.data, accepted)

  await sql.query('UPDATE public.editferry_task_grants SET rename_title=false WHERE task_id=$1 AND user_id=$2', [
    task, user.id,
  ])
  const revokedEdit = { ...edit, p_operation: randomUUID(), p_base: 2, p_title: 'Permission removed' }
  const rejected = { status: 'rejected', version: 2 }
  assert.deepEqual(await outcome(revokedEdit, freshToken), rejected)
  assert.deepEqual(await outcome(edit, freshToken), accepted)
  await sql.query('UPDATE public.editferry_task_grants SET rename_title=true WHERE task_id=$1 AND user_id=$2', [
    task, user.id,
  ])
  assert.deepEqual(await outcome(revokedEdit, freshToken), rejected)
  const signedOut = await client.auth.signOut({ scope: 'local' })
  assert.ok(!signedOut.error, 'Could not revoke the fresh session.')
  assert.equal((await invoke(edit, freshToken)).status, 401)
  await sql.query('DELETE FROM public.editferry_task_grants WHERE task_id=$1 AND user_id=$2', [task, user.id])
  assert.deepEqual(await outcome(edit, user.token), { status: 'denied' })

  const receipts = await sql.query(
    'SELECT operation, result FROM editferry_private.rename_receipts WHERE actor=$1',
    [user.id],
  )
  assert.deepEqual(new Map(receipts.rows.map((row) => [row.operation, row.result])), new Map([
    [edit.p_operation, accepted],
    [revokedEdit.p_operation, rejected],
  ]))
  const row = await sql.query('SELECT title, title_version FROM public.editferry_tasks WHERE id=$1', [task])
  assert.deepEqual(row.rows, [{ title: edit.p_title, title_version: 2 }])
  console.log('PASS Edge authentication, concurrent replay, fresh session, shared receipt and permission changes')
}
