import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

// Run against a fresh, disposable record and the same adapter used by the app.
export async function verifyRenameContract({
  client,
  scope,
  unassigned,
  operations,
  readServerTitle,
  title,
}) {
  assert.equal(await operations.access(client, scope), true, 'The fixture account needs title access')
  const otherScope = { ...scope, actor: unassigned.actor }
  assert.equal(
    await operations.access(unassigned.client, otherScope),
    false,
    'The other account is unassigned',
  )

  const before = await readServerTitle()
  assert.notEqual(title, before.title, 'Supply a distinct valid title')
  const edit = { title, base: before.version }
  const id = randomUUID()
  const wrongActor = await operations.rename(unassigned.client, scope, id, edit)
  assert.equal(wrongActor.status, 'denied', 'The server must bind the supplied actor to the caller')

  const send = () => operations.rename(client, scope, id, edit)
  const [accepted, retry] = await Promise.all([send(), send()])
  assert.equal(accepted.status, 'synced')
  assert.deepEqual(retry, accepted, 'Concurrent deliveries must return the same receipt')
  assert.deepEqual(await send(), accepted, 'Replay after commit must return the original receipt')
  assert.equal(
    (await operations.rename(client, scope, id, { ...edit, title: before.title })).status,
    'rejected',
  )
  assert.equal(
    (await operations.rename(client, scope, randomUUID(), { ...edit, title: before.title })).status,
    'conflict',
  )
  assert.deepEqual(
    await readServerTitle(),
    { title, version: before.version + 1 },
    'Expected one logical rename',
  )
  assert.equal(accepted.version, before.version + 1)
}
