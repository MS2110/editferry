import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { sessionClaims, uuid } from './session-id.js'
import { Schema, Table, column } from '@powersync/common'
import { assertEnabled, editingState } from './rollout.js'
import { checkedRequest, readSyncStatus, recordOutcome } from './sync-status.js'
export { SyncRollout } from './rollout.js'
export { createTaskRpcOperations } from './task-rpc.js'

const { text, integer } = column
export const taskSchema = new Schema({
  editferry_tasks: new Table({ title: text, title_version: integer }),
  // Display state survives a restart even after the upload leaves the engine's queue.
  draft: new Table(
    {
      title: text,
      base: integer,
      status: text,
      version: integer,
      attempts: integer,
      previous_attempts: integer,
      queued_at: integer,
      original: text,
    },
    { localOnly: true },
  ),
  access: new Table(
    { checked: integer, until: integer, login: text, rollout_revision: integer },
    { localOnly: true },
  ),
  sync_health: new Table({ synced_at: integer }, { localOnly: true }),
  renames: new Table({ title: text, base: integer, contract: integer }, { insertOnly: true }),
})

const maxAttempts = 5
const pilotTitleLimit = 200
const terminal = ['synced', 'conflict', 'rejected', 'incompatible', 'paused']

function expiryMs(seconds) {
  if (typeof seconds !== 'number') return NaN
  const ms = seconds * 1000
  return Number.isSafeInteger(ms) ? ms : NaN
}

class EditError extends Error {}

async function editTransaction(db, work) {
  try {
    return await db.writeTransaction(work)
  } catch (error) {
    if (error instanceof EditError) throw error
    throw new Error(
      'Device storage could not confirm the change. Keep this screen open, free space and check the saved title before retrying.',
      { cause: error },
    )
  }
}

// Check within the same transaction as the replacement. PowerSync acknowledges its queue
// in a separate commit after the draft outcome, so a terminal draft can still have a queue entry.
async function requireEmptyQueue(tx) {
  if (await tx.getOptional('SELECT 1 FROM ps_crud LIMIT 1')) {
    throw new EditError('Wait for the current edit to finish syncing.')
  }
}

function validTitle(title, limit) {
  return typeof title === 'string' && title.trim() !== '' && Array.from(title).length <= limit
}

function compatible(edit, maxTitleLength) {
  const data = edit.opData
  return (
    edit.table === 'renames' &&
    edit.op === 'PUT' &&
    uuid.test(edit.id) &&
    data &&
    (data.contract === undefined || data.contract === 1) &&
    Object.keys(data).every((key) => ['base', 'title', 'contract'].includes(key)) &&
    validTitle(data.title, maxTitleLength) &&
    Number.isSafeInteger(data.base) &&
    data.base >= 1
  )
}

export function databaseName({ project, actor, workspace, task }) {
  if (!project || ![actor, workspace, task].every((id) => uuid.test(id))) {
    throw new Error('Choose a valid account, workspace and task.')
  }
  const scope = JSON.stringify([project, actor, workspace, task])
  return 'editferry-v1-' + bytesToHex(sha256(utf8ToBytes(scope))) + '.db'
}

// All scope values are fixed for the lifetime of a handle. A host must dispose it on
// identity/scope change and mount a fresh screen, including clearing its input fields.
export class TaskSession {
  #snapshotListeners = new Map()
  #maxTitleLength
  #lastToken
  #lastClaims

  constructor({
    db, client, scope, endpoint, operations, windowMs, isCurrent, rollout, maxTitleLength = pilotTitleLimit,
  }) {
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error('Invalid offline window.')
    if (!Number.isSafeInteger(maxTitleLength) || maxTitleLength < 1)
      throw new Error('maxTitleLength must be a positive safe integer.')
    this.#maxTitleLength = maxTitleLength
    if (db.database.name !== databaseName(scope))
      throw new Error('Open the database for this account, workspace and task.')
    Object.assign(this, {
      db,
      client,
      scope: Object.freeze({ ...scope }),
      endpoint,
      operations,
      windowMs,
      isCurrent,
      rollout,
    })
    this.failure = null
    this.denied = false
    this.denialGeneration = 0
    this.closed = false
    this.connected = false
  }

  assertCurrent() {
    if (this.closed || !this.isCurrent()) throw new EditError('The active account or workspace changed.')
  }

  async identity() {
    this.assertCurrent()
    let session
    try {
      session = (await this.client.auth.getSession()).data.session
    } catch {
      this.failure = 'access-check'
      throw new EditError('Could not check the signed-in account.')
    }
    this.assertCurrent()
    if (session?.user.id !== this.scope.actor) throw new EditError('Sign in to the original account.')
    return session
  }

  #sessionBounds(session) {
    const token = session.access_token
    if (token !== this.#lastToken) {
      this.#lastToken = token
      this.#lastClaims = sessionClaims(token)
    }
    if (!this.#lastClaims) throw new EditError('Reconnect with a valid Supabase session.')
    const { login, exp } = this.#lastClaims
    return { login, expires: Math.min(expiryMs(exp), expiryMs(session.expires_at)) }
  }

  async setDenied() {
    this.denied = true
    this.denialGeneration++
    this.mustMarkDenial = true
    // Hide the task even if SQLite cannot commit the denial marker.
    for (const listener of this.#snapshotListeners.keys()) listener()
    await this.markDenied()
  }

  async markDenied() {
    // A kill between invalidation and engine cleanup must still leave the scope locked.
    await this.db.writeTransaction(async (tx) => {
      const marker = await tx.getOptional('SELECT until FROM access WHERE id = ?', ['scope'])
      if (marker?.until === 0) return
      await tx.execute('DELETE FROM draft')
      await tx.execute('DELETE FROM sync_health')
      await tx.execute('INSERT OR REPLACE INTO access (id, checked, until) VALUES (?, -1, 0)', ['scope'])
    })
    this.mustMarkDenial = false
  }

  async purgeIfRevoked() {
    if (this.purging) return this.purging
    this.purging = this.finishPurge().finally(() => {
      this.purging = null
    })
    return this.purging
  }

  async finishPurge() {
    if (this.mustMarkDenial) await this.markDenied()
    const marker = await this.db.getOptional('SELECT checked FROM access WHERE id = ?', ['scope'])
    if (marker?.checked !== -1) return
    this.denied = true
    // Keep the content-free marker through the engine clear, including across a crash.
    await this.db.disconnectAndClear({ clearLocal: false })
    this.connected = false
    await this.db.execute('UPDATE access SET checked = 0 WHERE id = ?', ['scope'])
    return true
  }

  async #requestAccess(renew) {
    const generation = this.denialGeneration
    const session = await this.identity()
    const { login, expires } = this.#sessionBounds(session)
    const start = Date.now()
    const allowed = await checkedRequest(
      this,
      'access-check',
      async () => {
        const result = await this.operations.access(this.client, this.scope)
        if (typeof result !== 'boolean') throw new Error('The access check must return a boolean.')
        return result
      },
      renew ? 'Could not check task access.' : undefined,
    )
    return { allowed, generation, start, login, expires }
  }

  async verify(renew, policy) {
    return this.#applyAccess(await this.#requestAccess(renew), renew, policy)
  }

  async #applyAccess({ allowed, generation, start, login, expires }, renew, policy) {
    const latest = this.#sessionBounds(await this.identity())
    if (latest.login !== login) throw new EditError('The active login changed.')
    if (!allowed) {
      await this.setDenied()
      return false
    }
    const until = Math.min(start + this.windowMs, expires, latest.expires)
    if (!Number.isSafeInteger(until) || until <= Date.now())
      throw new EditError('Reconnect to renew this session.')
    if (!renew) return !this.denied && generation === this.denialGeneration
    const renewed = await this.db.writeTransaction(async (tx) => {
      this.assertCurrent()
      if (generation !== this.denialGeneration || this.mustMarkDenial) return false
      const marker = await tx.getOptional('SELECT checked FROM access WHERE id = ?', ['scope'])
      if (marker?.checked === -1) return false
      await tx.execute(
        'INSERT OR REPLACE INTO access (id, checked, until, login, rollout_revision) VALUES (?, ?, ?, ?, ?)',
        ['scope', start, until, login, policy?.enabled ? policy.revision : null],
      )
      return true
    })
    if (!renewed || generation !== this.denialGeneration) return false
    this.denied = false
    return true
  }

  async refresh() {
    if (this.refreshing) return this.refreshing
    this.refreshing = this.refreshConnection().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  async #prepareRefresh() {
    // Rollout-controlled sessions must read the flag after cleanup and before checking access.
    if (this.db.ready !== false || this.rollout || this.denied || this.purging) {
      await this.purgeIfRevoked()
      return
    }
    const generation = this.denialGeneration
    const cleanupRequest = this.purgeIfRevoked()
    const permissionRequest = this.#requestAccess(true).then(async (result) => {
      // Hide cached work on a confirmed denial, even while SQLite is opening.
      if (!result.allowed) await this.#applyAccess(result, true)
      return result
    })
    const [cleanup, permission] = await Promise.allSettled([cleanupRequest, permissionRequest])
    // A persisted revocation requires a new online decision after the engine has cleared.
    if (cleanup.status === 'fulfilled' && cleanup.value && generation === this.denialGeneration) return
    if (permission.status === 'rejected') throw permission.reason
    if (cleanup.status === 'rejected') throw cleanup.reason
    return permission.value
  }

  async refreshConnection() {
    const permission = await this.#prepareRefresh()
    if (permission?.allowed === false) {
      await this.purgeIfRevoked()
      return
    }
    let policy
    try {
      policy = await this.checkRollout()
    } catch {
      // A flag service outage must still allow us to discover and purge a revoked scope.
    }
    const result = permission ?? (await this.#requestAccess(true))
    if (!(await this.#applyAccess(result, true, policy))) {
      await this.purgeIfRevoked()
      return
    }
    this.assertCurrent()
    if (this.rollout && !policy) throw new Error('Could not check the rollout setting.')
    if (this.connected) return
    await this.db.connect({
      powerSyncEndpoint: this.endpoint,
      retryDelayMs: 5000,
      // A task allows one pending rename. Let its next queue notification run promptly.
      crudUploadThrottleMs: 250,
      params: { workspace: this.scope.workspace, task: this.scope.task },
      authenticator: { resolveCredentials: async () => (await this.identity()).access_token },
      upload: async () => {
        try {
          await this.upload()
        } catch {
          // PowerSync may log delivery errors. Adapter and SQLite messages can contain task data.
          throw new Error('The queued edit could not be uploaded.')
        }
      },
    })
    this.connected = true
  }

  checkRollout() {
    return checkedRequest(this, 'rollout-check', () => this.rollout?.refresh())
  }

  editing(revision) {
    return this.rollout ? { editing: editingState(this.rollout, revision) } : {}
  }

  async grant(reader, session) {
    this.assertCurrent()
    const lease = await reader.getOptional(
      'SELECT checked, until, login, rollout_revision FROM access WHERE id = ?',
      ['scope'],
    )
    const editing = this.editing(lease?.rollout_revision)
    this.assertCurrent()
    if (this.denied || lease?.until === 0) {
      return { access: 'denied', ...editing, purgePending: this.mustMarkDenial || lease?.checked === -1 }
    }
    const now = Date.now()
    if (
      !lease ||
      !Number.isSafeInteger(lease.checked) ||
      !Number.isSafeInteger(lease.until) ||
      now < lease.checked ||
      now >= lease.until
    )
      return { access: 'locked', ...editing }
    const { login, expires } = this.#sessionBounds(session)
    // fdd5f9a leases predate the login column. Its persisted Supabase session must
    // have signed in before the lease was issued to reopen it without a network.
    const signedIn = Date.parse(session.user.last_sign_in_at)
    if (lease.login ? lease.login !== login : !(signedIn <= lease.checked))
      return { access: 'locked', ...editing }
    const expiresAt = Math.min(lease.until, lease.checked + this.windowMs, expires)
    if (!Number.isSafeInteger(expiresAt) || now >= expiresAt) return { access: 'locked', ...editing }
    return { access: 'open', expiresAt, ...editing }
  }

  async readIdentity() {
    try {
      const session = await this.identity()
      this.#sessionBounds(session)
      return session
    } catch {
      this.assertCurrent()
      return null
    }
  }

  async syncStatus() {
    const session = await this.readIdentity()
    if (!session) return { access: 'locked', editing: editingState(this.rollout), failure: this.failure }
    return this.db.readTransaction((tx) => readSyncStatus(this, tx, session))
  }

  onSnapshotChange(listener) {
    this.assertCurrent()
    const notify = () => {
      if (this.closed || !this.#snapshotListeners.has(notify)) return
      try {
        listener()
      } catch {
        // An observer cannot interrupt revocation or a rollout update.
      }
    }
    // A snapshot combines these tables with the current lease and identity checks.
    const stopTables = this.db.onChangeWithCallback(
      { onChange: notify },
      { tables: ['editferry_tasks', 'draft', 'access'] },
    )
    const stopRollout = this.rollout?.onChange?.(notify)
    const unsubscribe = () => {
      if (!this.#snapshotListeners.delete(notify)) return
      stopTables()
      stopRollout?.()
    }
    this.#snapshotListeners.set(notify, unsubscribe)
    return unsubscribe
  }

  async snapshot() {
    const session = await this.readIdentity()
    if (!session) return { access: 'locked', ...this.editing() }
    return this.db.readTransaction(async (tx) => {
      const grant = await this.grant(tx, session)
      if (grant.access !== 'open') return grant
      const record = await tx.getOptional('SELECT title, title_version FROM editferry_tasks WHERE id = ?', [
        this.scope.task,
      ])
      const draft = await tx.getOptional('SELECT * FROM draft LIMIT 1')
      this.assertCurrent()
      if (this.denied) return { access: 'denied', purgePending: true, ...this.editing() }
      if (Date.now() >= grant.expiresAt) return { access: 'locked', ...this.editing() }
      if (!record) return { ...grant, status: 'loading' }
      if (!draft || (draft.status === 'synced' && record.title_version >= draft.version)) {
        return { ...grant, status: 'synced', title: record.title, version: record.title_version }
      }
      return {
        ...grant,
        status: draft.status,
        title: draft.title,
        serverTitle: record.title,
        version: record.title_version,
        waitingForServer: record.title_version < draft.version,
      }
    })
  }

  assertEditable(policy, grant) {
    this.assertCurrent()
    if (editingState(this.rollout, policy?.revision) !== 'enabled')
      throw new EditError('Sync settings changed or editing is paused. Check again online.')
    if (
      this.denied ||
      grant.access !== 'open' ||
      grant.editing === 'check-required' ||
      Date.now() >= grant.expiresAt
    )
      throw new EditError('Reconnect to verify access.')
  }

  async save(title, seenVersion) {
    const policy = this.rollout?.policy
    const value = title.trim()
    if (!validTitle(value, this.#maxTitleLength))
      throw new Error(`Enter a title of 1 to ${this.#maxTitleLength} characters.`)
    const session = await this.identity()
    await editTransaction(this.db, async (tx) => {
      const grant = await this.grant(tx, session)
      this.assertEditable(policy, grant)
      const current = await tx.getOptional('SELECT title_version FROM editferry_tasks WHERE id = ?', [
        this.scope.task,
      ])
      const draft = await tx.getOptional('SELECT * FROM draft LIMIT 1')
      if (!current || draft?.status === 'pending' || current.title_version < (draft?.version ?? 0)) {
        throw new EditError('Wait for the current edit to finish syncing.')
      }
      if (!Number.isInteger(seenVersion) || seenVersion < 1 || seenVersion > current.title_version)
        throw new EditError('Open the task before editing.')
      await requireEmptyQueue(tx)
      const { id } = await tx.get('SELECT uuid() AS id')
      await tx.execute('DELETE FROM draft')
      await tx.execute(
        "INSERT INTO draft (id, title, base, status, queued_at, attempts) VALUES (?, ?, ?, 'pending', ?, 0)",
        [id, value, seenVersion, Date.now()],
      )
      await tx.execute('INSERT INTO renames (id, title, base, contract) VALUES (?, ?, ?, 1)', [
        id,
        value,
        seenVersion,
      ])
      this.assertEditable(policy, grant)
    })
  }

  async discard() {
    const session = await this.identity()
    await editTransaction(this.db, async (tx) => {
      if ((await this.grant(tx, session)).access !== 'open')
        throw new EditError('Reconnect to verify access.')
      await requireEmptyQueue(tx)
      await tx.execute("DELETE FROM draft WHERE status IN ('rejected', 'conflict', 'paused', 'incompatible')")
      this.assertCurrent()
    })
  }

  async retry() {
    const policy = this.rollout?.policy
    const session = await this.identity()
    await editTransaction(this.db, async (tx) => {
      const grant = await this.grant(tx, session)
      this.assertEditable(policy, grant)
      const draft = await tx.getOptional("SELECT * FROM draft WHERE status = 'paused'")
      if (!draft) throw new EditError('There is no paused edit to retry.')
      await requireEmptyQueue(tx)
      // Explicit retry starts a new delivery budget, preserving the per-operation support count.
      await tx.execute(
        `UPDATE draft SET previous_attempts = coalesce(previous_attempts, 0) + coalesce(attempts, 0),
          attempts = 0, status = 'pending' WHERE id = ?`,
        [draft.id],
      )
      await tx.execute('INSERT INTO renames (id, title, base, contract) VALUES (?, ?, ?, 1)', [
        draft.id,
        draft.title,
        draft.base,
      ])
      this.assertEditable(policy, grant)
    })
  }

  upload() {
    if (!this.uploading) {
      this.uploading = this.uploadNext().finally(() => {
        this.uploading = null
      })
    }
    return this.uploading
  }

  async uploadNext() {
    this.assertCurrent()
    const batch = await this.db.getNextCrudTransaction()
    if (!batch) return
    const [edit] = batch.crud
    if (batch.crud.length !== 1) throw new Error('This queue needs a compatible app version.')
    const policy = await this.checkRollout()
    assertEnabled(this.rollout, policy)
    const generation = this.denialGeneration
    // Access checks during an outage consume no rename attempts.
    if (!(await this.verify(false))) {
      // The upload callback must return before disconnect can finish.
      void this.purgeIfRevoked().catch(() => {})
      throw new Error('Access revoked.')
    }
    const send = await this.db.writeTransaction(async (tx) => {
      this.assertCurrent()
      const lease = await tx.getOptional('SELECT until FROM access WHERE id = ?', ['scope'])
      if (this.denied || generation !== this.denialGeneration || !lease?.until)
        throw new Error('Reconnect to verify access.')
      assertEnabled(this.rollout, policy)
      const draft = await tx.getOptional('SELECT * FROM draft LIMIT 1')
      if (draft?.id !== edit.id) {
        // fdd5f9a allowed replacing or discarding a FINISHED draft before the engine
        // acknowledged its entry. Recognize those entries by the old pilot's title limit.
        if (compatible(edit, pilotTitleLimit) && edit.opData.contract === undefined) {
          if (!draft) {
            // Recover the immutable proposal for explicit resolution if the old draft
            // was lost. This also covers a crash immediately after an old-client discard.
            await tx.execute("INSERT INTO draft (id, title, base, status) VALUES (?, ?, ?, 'incompatible')", [
              edit.id,
              edit.opData.title,
              edit.opData.base,
            ])
            return false
          }
          const successor = await tx.getOptional(
            "SELECT 1 FROM ps_crud WHERE id > ? AND json_extract(data, '$.id') = ? LIMIT 1",
            [edit.clientId, draft.id],
          )
          if (successor) return false
        }
        throw new Error('A queued edit has no matching draft. Keep this database for recovery.')
      }
      if (terminal.includes(draft.status)) return false
      if (draft.status !== 'pending') throw new Error('This draft needs a compatible app version.')
      if (
        !compatible(edit, this.#maxTitleLength) ||
        edit.opData.title !== draft.title ||
        edit.opData.base !== draft.base
      ) {
        // Preserve the original queue envelope until the user resolves this proposal.
        await tx.execute("UPDATE draft SET status = 'incompatible', original = ? WHERE id = ?", [
          JSON.stringify(edit.toJSON()),
          edit.id,
        ])
        return false
      }
      if ((draft.attempts ?? 0) >= maxAttempts) {
        await tx.execute("UPDATE draft SET status = 'paused' WHERE id = ?", [edit.id])
        return false
      }
      assertEnabled(this.rollout, policy)
      // Reserve before sending. A process kill at any later instruction spends one attempt.
      await tx.execute('UPDATE draft SET attempts = coalesce(attempts, 0) + 1 WHERE id = ?', [edit.id])
      assertEnabled(this.rollout, policy)
      return true
    })
    if (send) {
      this.assertCurrent()
      if (this.denied || generation !== this.denialGeneration) throw new Error('Access revoked.')
      assertEnabled(this.rollout, policy)
      const { title, base } = edit.opData
      const outcome = await checkedRequest(this, 'upload', () =>
        this.operations.rename(this.client, this.scope, edit.id, { title, base }),
      )
      this.assertCurrent()
      if (outcome?.status === 'denied') {
        await this.setDenied()
        void this.purgeIfRevoked().catch(() => {})
        throw new Error('Access revoked.')
      }
      assertEnabled(this.rollout, policy)
      await this.db.writeTransaction(async (tx) => {
        if (this.denied || generation !== this.denialGeneration) throw new Error('Access revoked.')
        await checkedRequest(this, 'upload', () => recordOutcome(tx, edit.id, outcome))
        this.assertCurrent()
        assertEnabled(this.rollout, policy)
      })
    }
    this.assertCurrent()
    assertEnabled(this.rollout, policy)
    await batch.complete()
  }

  async close() {
    this.closed = true
    for (const unsubscribe of this.#snapshotListeners.values()) unsubscribe()
    await Promise.allSettled([this.refreshing, this.uploading, this.purging])
    await this.db.close({ disconnect: true })
  }
}
