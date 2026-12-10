import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { uuid } from './session-id.js'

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

// Inspect the completed download, including all columns, before UI filtering.
export async function verifyDownloadScope({ download, allowed, wrongWorkspace, unassigned, expectedRows }) {
  assert.ok(expectedRows.length, 'Give the allowed account at least one visible test record')
  assert.deepEqual(await download(allowed), expectedRows, 'Check every field sent to the allowed account')
  assert.deepEqual(await download(wrongWorkspace), [], 'The other workspace must receive no test records')
  assert.deepEqual(await download(unassigned), [], 'The unassigned account must receive no test records')
}

// Each callback drives the adopter’s real UI, backend or network fault fixture.
export async function verifyOfflineRename({
  title, saveOffline, restartOffline, expectPending, beforeReconnect,
  reconnectWithLostReply, expectSynced, expectPeerTitle, readServer, readDelivery, operationTrace,
}) {
  const before = await readServer()
  assert.notEqual(title, before.title, 'Choose a new title for the disposable task')
  await saveOffline(title)
  await expectPending(title)
  let savedId
  if (operationTrace) {
    savedId = await operationTrace.readPendingId()
    assert.ok(typeof savedId === 'string' && uuid.test(savedId), 'The pending edit needs an operation UUID')
  }
  await restartOffline()
  await expectPending(title)
  if (operationTrace) {
    assert.ok((await operationTrace.readPendingId()) === savedId, 'Restart must preserve the operation ID')
    assert.equal(await operationTrace.hasSyncedReceipt(savedId), false, 'The offline edit already has a server receipt')
  }
  assert.deepEqual(await readServer(), before, 'The edit must still be local after a cold launch')
  if (beforeReconnect) await beforeReconnect()
  await reconnectWithLostReply()
  await expectSynced(title)
  await expectPeerTitle(title)
  const { lostReply, attempts } = await readDelivery()
  assert.ok(lostReply && attempts >= 2, 'The first accepted response must be lost and the edit retried')
  assert.deepEqual(await readServer(), {
    title, version: before.version + 1, receipts: before.receipts + 1,
  }, 'Retry must produce exactly one logical rename')
  if (operationTrace) {
    assert.equal(await operationTrace.hasSyncedReceipt(savedId), true, 'The saved operation must have its own synced receipt')
  }
}
