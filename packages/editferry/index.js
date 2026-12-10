import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { Schema, Table, column } from '@powersync/common'

const { text, integer } = column
export const taskSchema = new Schema({
  editferry_tasks: new Table({ title: text, title_version: integer }),
  // Display state survives a restart even after the upload leaves the engine's queue.
  draft: new Table({ title: text, base: integer, status: text, version: integer }, { localOnly: true }),
  access: new Table({ checked: integer, until: integer }, { localOnly: true }),
  renames: new Table({ title: text, base: integer }, { insertOnly: true }),
})

const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i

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
  constructor({ db, client, scope, endpoint, operations, windowMs, isCurrent }) {
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error('Invalid offline window.')
    databaseName(scope)
    Object.assign(this, { db, client, scope: { ...scope }, endpoint, operations, windowMs, isCurrent })
    this.denied = false
    this.denialGeneration = 0
    this.closed = false
    this.connected = false
  }

  assertCurrent() {
    if (this.closed || !this.isCurrent()) throw new Error('The active account or workspace changed.')
  }

  async identity() {
    this.assertCurrent()
    const {
      data: { session },
    } = await this.client.auth.getSession()
    this.assertCurrent()
    if (session?.user.id !== this.scope.actor) throw new Error('Sign in to the original account.')
    return session
  }

  async setDenied() {
    this.denied = true
    this.denialGeneration++
    // A kill between invalidation and engine cleanup must still leave the scope locked.
    await this.db.writeTransaction(async (tx) => {
      const marker = await tx.getOptional('SELECT until FROM access WHERE id = ?', ['scope'])
      if (marker?.until === 0) return
      await tx.execute('DELETE FROM draft')
      await tx.execute('INSERT OR REPLACE INTO access (id, checked, until) VALUES (?, -1, 0)', ['scope'])
    })
  }

  async purgeIfRevoked() {
    if (this.purging) return this.purging
    this.purging = this.finishPurge().finally(() => {
      this.purging = null
    })
    return this.purging
  }

  async finishPurge() {
    const marker = await this.db.getOptional('SELECT checked FROM access WHERE id = ?', ['scope'])
    if (marker?.checked !== -1) return
    this.denied = true
    // Keep the content-free marker through the engine clear, including across a crash.
    await this.db.disconnectAndClear({ clearLocal: false })
    this.connected = false
    await this.db.execute('UPDATE access SET checked = 0 WHERE id = ?', ['scope'])
  }

  async verify(renew) {
    const session = await this.identity()
    const generation = this.denialGeneration
    const start = Date.now()
    const allowed = await this.operations.access(this.client, this.scope)
    this.assertCurrent()
    if (typeof allowed !== 'boolean') throw new Error('The access check must return a boolean.')
    if (!allowed) {
      await this.setDenied()
      return false
    }
    if (!renew) return !this.denied
    const until = Math.min(start + this.windowMs, session.expires_at * 1000)
    return this.db.writeTransaction(async (tx) => {
      this.assertCurrent()
      if (generation !== this.denialGeneration) return false
      await tx.execute('INSERT OR REPLACE INTO access (id, checked, until) VALUES (?, ?, ?)', [
        'scope',
        start,
        until,
      ])
      this.denied = false
      return true
    })
  }

  async refresh() {
    if (this.refreshing) return this.refreshing
    this.refreshing = this.refreshConnection().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  async refreshConnection() {
    await this.purgeIfRevoked()
    if (!(await this.verify(true))) {
      await this.purgeIfRevoked()
      return
    }
    this.assertCurrent()
    if (this.connected) return
    await this.db.connect({
      powerSyncEndpoint: this.endpoint,
      params: { workspace: this.scope.workspace, task: this.scope.task },
      authenticator: { resolveCredentials: async () => (await this.identity()).access_token },
      upload: () => this.upload(),
    })
    this.connected = true
  }

  async grant(reader) {
    this.assertCurrent()
    const lease = await reader.getOptional('SELECT checked, until FROM access WHERE id = ?', ['scope'])
    this.assertCurrent()
    if (this.denied || lease?.until === 0) return { access: 'denied' }
    const now = Date.now()
    if (!lease || now < lease.checked || now >= lease.until) return { access: 'locked' }
    return { access: 'open', expiresAt: lease.until }
  }

  async snapshot() {
    return this.db.readTransaction(async (tx) => {
      const grant = await this.grant(tx)
      if (grant.access !== 'open') return grant
      const record = await tx.getOptional('SELECT title, title_version FROM editferry_tasks WHERE id = ?', [
        this.scope.task,
      ])
      const draft = await tx.getOptional('SELECT * FROM draft LIMIT 1')
      this.assertCurrent()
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

  async save(title, seenVersion) {
    const value = title.trim()
    if (!value || Array.from(value).length > 200) throw new Error('Enter a title of 1 to 200 characters.')
    await this.db.writeTransaction(async (tx) => {
      if ((await this.grant(tx)).access !== 'open') throw new Error('Reconnect to verify access.')
      const current = await tx.getOptional('SELECT title_version FROM editferry_tasks WHERE id = ?', [
        this.scope.task,
      ])
      const draft = await tx.getOptional('SELECT * FROM draft LIMIT 1')
      if (!current || draft?.status === 'pending' || current.title_version < (draft?.version ?? 0)) {
        throw new Error('Wait for the current edit to finish syncing.')
      }
      if (!Number.isInteger(seenVersion) || seenVersion < 1 || seenVersion > current.title_version)
        throw new Error('Open the task before editing.')
      const { id } = await tx.get('SELECT uuid() AS id')
      await tx.execute('DELETE FROM draft')
      await tx.execute("INSERT INTO draft (id, title, base, status) VALUES (?, ?, ?, 'pending')", [
        id,
        value,
        seenVersion,
      ])
      await tx.execute('INSERT INTO renames (id, title, base) VALUES (?, ?, ?)', [id, value, seenVersion])
      this.assertCurrent()
    })
  }

  async discard() {
    await this.db.writeTransaction(async (tx) => {
      if ((await this.grant(tx)).access !== 'open') throw new Error('Reconnect to verify access.')
      await tx.execute("DELETE FROM draft WHERE status IN ('rejected', 'conflict')")
    })
  }

  async upload() {
    const batch = await this.db.getNextCrudTransaction()
    if (!batch) return
    // An unreachable server throws; PowerSync retains the whole transaction for retry.
    if (!(await this.verify(false))) {
      // The upload callback must return before disconnect can finish.
      void this.purgeIfRevoked().catch(() => {})
      throw new Error('Access revoked.')
    }
    for (const edit of batch.crud) {
      if (edit.table !== 'renames' || edit.op !== 'PUT') throw new Error('Unknown pilot operation.')
      this.assertCurrent()
      const outcome = await this.operations.rename(this.client, this.scope, edit.id, edit.opData)
      this.assertCurrent()
      if (outcome.status === 'denied') {
        await this.setDenied()
        void this.purgeIfRevoked().catch(() => {})
        throw new Error('Access revoked.')
      }
      if (!['synced', 'conflict', 'rejected'].includes(outcome.status))
        throw new Error('Unknown server outcome.')
      if (outcome.status !== 'rejected' && (!Number.isSafeInteger(outcome.version) || outcome.version < 1)) {
        throw new Error('The server did not return a title revision.')
      }
      await this.db.execute('UPDATE draft SET status = ?, version = ? WHERE id = ?', [
        outcome.status,
        outcome.version ?? 0,
        edit.id,
      ])
    }
    await batch.complete()
  }

  async close() {
    this.closed = true
    try {
      await Promise.all([this.refreshing, this.purging])
    } catch {
      /* An in-flight check can end on account switch. */
    }
    await this.db.close({ disconnect: true })
  }
}
