const states = ['pending', 'synced', 'conflict', 'rejected', 'paused', 'incompatible']
const operationId = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i

// Read only support fields. Snapshots and adapter errors can contain private data.
export async function readSyncStatus(session, tx, identity) {
  session.assertCurrent()
  const draft = await tx.getOptional(
    'SELECT id, status, queued_at, attempts, previous_attempts FROM draft LIMIT 1',
  )
  const recent = await tx.getOptional('SELECT synced_at FROM sync_health WHERE id = ?', ['scope'])
  const grant = await session.grant(tx, identity)
  session.assertCurrent()
  const status = { access: grant.access, editing: grant.editing ?? 'enabled', failure: session.failure }
  if (session.denied) return { ...status, access: 'denied' }
  if (grant.access !== 'open') return status
  if (Date.now() >= grant.expiresAt) return { ...status, access: 'locked' }
  const attempts = Number.isSafeInteger(draft?.attempts) ? draft.attempts : 0
  const previous = Number.isSafeInteger(draft?.previous_attempts) ? draft.previous_attempts : 0
  return {
    ...status,
    state: draft ? (states.includes(draft.status) ? draft.status : 'incompatible') : 'idle',
    operationId: operationId.test(draft?.id) ? draft.id : null,
    pendingSince:
      draft?.status === 'pending' && Number.isSafeInteger(draft.queued_at) ? draft.queued_at : null,
    attempts: attempts + previous,
    lastSyncedAt: Number.isSafeInteger(recent?.synced_at) ? recent.synced_at : null,
  }
}

export async function checkedRequest(session, kind, request, publicMessage) {
  try {
    const result = await request()
    if (session.failure === kind) session.failure = null
    return result
  } catch (error) {
    session.failure = kind
    throw publicMessage ? new Error(publicMessage) : error
  }
}

export async function recordOutcome(tx, id, outcome) {
  if (!['synced', 'conflict', 'rejected'].includes(outcome?.status))
    throw new Error('Unknown server outcome.')
  if (
    (outcome.status !== 'rejected' || outcome.version != null) &&
    (!Number.isSafeInteger(outcome.version) || outcome.version < 1)
  ) {
    throw new Error('The server did not return a title revision.')
  }
  await tx.execute('UPDATE draft SET status = ?, version = ? WHERE id = ?', [
    outcome.status,
    outcome.version ?? 0,
    id,
  ])
  if (outcome.status === 'synced') {
    await tx.execute('INSERT OR REPLACE INTO sync_health (id, synced_at) VALUES (?, ?)', [
      'scope',
      Date.now(),
    ])
  }
}
