import assert from 'node:assert/strict'

export const pending = 'Saved on this device'
export const denied = 'Access removed. Local task data and any pending edit are discarded.'
export const reconnecting = 'Working from this device. Reconnecting…'

export async function savePendingTitle(ui, title) {
  await ui.fill('Task title', title, true)
  await ui.tap('Save title')
  await ui.see(pending)
  await ui.see(title)
}

// The installed app and the Chromium check use the same screen and assertions.
export async function runMobileAccess({
  ui, restartOffline, setOffline, taskState, writeTitle, expectPeerTitle,
  conflictReceipts, countRenameRequests, revoke, regrant,
}) {
  const before = await taskState()
  await ui.see(before.title)
  await ui.see('Synced')
  await expectPeerTitle(before.title, before.title_version)
  await ui.see('Task title')

  const proposal = 'Offline title proposal'
  await setOffline(true)
  await savePendingTitle(ui, proposal)
  assert.deepEqual(await taskState(), before)

  const serverTitle = 'Title changed on the server'
  const version = before.title_version + 1
  await writeTitle(serverTitle)
  await expectPeerTitle(serverTitle, version)
  assert.deepEqual(await taskState(), { title: serverTitle, title_version: version, receipts: before.receipts })

  await setOffline(false)
  await ui.see('Needs attention', 60000)
  await ui.see('Another edit reached the server first.')
  await ui.see(proposal)
  await ui.see(`Current server title · ${serverTitle}`)
  const conflicted = { title: serverTitle, title_version: version, receipts: before.receipts + 1 }
  assert.deepEqual(await taskState(), conflicted)
  assert.deepEqual(await conflictReceipts(), [{ status: 'conflict', version }])

  await ui.tap('Use server title')
  await ui.see('Synced')
  await ui.see(serverTitle)
  await ui.absent(proposal)
  await ui.absent('Needs attention')
  assert.deepEqual(await taskState(), conflicted)
  console.log('PASS offline conflict shows both titles, records one conflict receipt and keeps the server revision')

  const revokedProposal = 'Pending title before read access was removed'
  const requests = countRenameRequests()
  await setOffline(true)
  await savePendingTitle(ui, revokedProposal)
  await revoke()
  await setOffline(false)

  async function expectRevoked() {
    await ui.see(denied, 60000)
    await ui.absent(revokedProposal)
    await ui.absent(serverTitle)
    await ui.absent('Task title')
    await ui.absent(pending)
  }

  await expectRevoked()
  assert.deepEqual(await taskState(), conflicted)
  assert.equal(countRenameRequests(), requests, 'The revoked proposal reached the rename endpoint.')

  const regrantedTitle = 'Title changed during read revocation'
  await writeTitle(regrantedTitle)
  await expectPeerTitle(regrantedTitle, version + 1)
  await expectRevoked()
  await ui.absent(regrantedTitle)
  await setOffline(true)
  await restartOffline()
  await expectRevoked()
  await ui.see(reconnecting)
  await ui.absent(regrantedTitle)

  await regrant()
  await setOffline(false)
  await ui.see(regrantedTitle, 60000)
  await ui.see('Synced')
  await ui.see('Task title')
  await ui.absent(revokedProposal)
  await ui.absent(serverTitle)
  await ui.absent(pending)
  assert.deepEqual(await taskState(), { title: regrantedTitle, title_version: version + 1, receipts: conflicted.receipts })
  assert.equal(countRenameRequests(), requests, 'The discarded proposal reached the rename endpoint after regrant.')
  console.log('PASS confirmed read revocation survives offline restart and regrant without uploading the discarded proposal')
}
