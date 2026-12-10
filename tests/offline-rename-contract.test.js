import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { verifyOfflineRename } from 'editferry/testing'

const original = randomUUID()

function fixture({ restored = original, receipt = original, alreadyAccepted = false } = {}) {
  let reopened = false
  let reconnected = false
  const done = async () => {}
  return {
    title: 'After',
    saveOffline: done,
    expectPending: done,
    restartOffline: async () => { reopened = true },
    reconnectWithLostReply: async () => { reconnected = true },
    expectSynced: done,
    expectPeerTitle: done,
    readDelivery: async () => ({ lostReply: true, attempts: 2 }),
    readServer: async () => reconnected
      ? { title: 'After', version: 2, receipts: 1 }
      : { title: 'Before', version: 1, receipts: 0 },
    operationTrace: {
      readPendingId: async () => reopened ? restored : original,
      hasSyncedReceipt: async id => alreadyAccepted || (reconnected && id === receipt),
    },
  }
}

test('a rename fixture can check the original receipt or use only its existing counters', async () => {
  await verifyOfflineRename(fixture())
  const { operationTrace, ...withoutTrace } = fixture()
  await verifyOfflineRename(withoutTrace)
})

test('the trace detects a different pending ID after restart', async () => {
  await assert.rejects(verifyOfflineRename(fixture({ restored: randomUUID() })), /preserve the operation ID/)
})

test('a receipt must be new and belong to the edit that was saved offline', async () => {
  await assert.rejects(verifyOfflineRename(fixture({ alreadyAccepted: true })), /already has a server receipt/)
  await assert.rejects(verifyOfflineRename(fixture({ receipt: randomUUID() })), /own synced receipt/)
})
