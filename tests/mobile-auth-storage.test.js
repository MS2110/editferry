import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthStorage } from '../examples/mobile/auth-storage.mjs'

const key = 'sample-auth-token'
const large = JSON.stringify('a'.repeat(1996) + '🚲é雨'.repeat(400))
const replacement = JSON.stringify('b'.repeat(3800))

function bridge() {
  const records = new Map()
  let writes = Infinity
  let deletes = Infinity
  return {
    records,
    failWriteAfter: (count) => { writes = count },
    failDeleteAfter: (count) => { deletes = count },
    async getItemAsync(key) {
      return records.get(key) ?? null
    },
    async setItemAsync(key, value) {
      if (writes-- === 0) throw new Error('Interrupted write')
      if (Buffer.byteLength(value) > 2048) throw new Error('Oversized value')
      // Round-trip through UTF-8 so splitting a surrogate pair would corrupt it.
      records.set(key, Buffer.from(value).toString())
    },
    async deleteItemAsync(key) {
      if (deletes-- === 0) throw new Error('Interrupted deletion')
      records.delete(key)
    },
  }
}

test('mobile Auth storage reads an existing session and round-trips Unicode across SecureStore entries', async () => {
  const secure = bridge()
  secure.records.set(key, large) // A session accepted before the storage adapter was added.
  const storage = createAuthStorage(secure)
  assert.ok(await storage.getItem(key) === large)
  await storage.setItem(key, large)
  assert.ok(secure.records.size > 1)
  assert.ok(await createAuthStorage(secure).getItem(key) === large)
  const small = JSON.stringify({ fixture: 'small' })
  await storage.setItem(key, small)
  assert.equal(secure.records.size, 1)
  assert.ok(secure.records.get(key) === small)
  await storage.removeItem(key)
  assert.equal(secure.records.size, 0)
})

test('an interrupted replacement keeps the last committed session and a retry clears obsolete parts', async () => {
  const secure = bridge()
  const storage = createAuthStorage(secure)
  await storage.setItem(key, large)
  secure.failWriteAfter(2)
  await assert.rejects(storage.setItem(key, replacement), /Interrupted write/)
  const restarted = createAuthStorage(secure)
  assert.ok(await restarted.getItem(key) === large)
  await restarted.setItem(key, replacement)
  assert.ok(await restarted.getItem(key) === replacement)
  assert.equal(secure.records.size, 4)
  await restarted.removeItem(key)
  assert.equal(secure.records.size, 0)
})

test('a cleanup interruption leaves the committed replacement readable and sign-out clears both slots', async () => {
  const secure = bridge()
  const storage = createAuthStorage(secure)
  await storage.setItem(key, large)
  secure.failDeleteAfter(0)
  await storage.setItem(key, replacement)
  const restarted = createAuthStorage(secure)
  assert.ok(await restarted.getItem(key) === replacement)
  assert.ok(secure.records.size > 4)
  await restarted.removeItem(key)
  assert.equal(secure.records.size, 0)
})

test('an interrupted sign-out cannot restore the session and a later read completes cleanup', async () => {
  const secure = bridge()
  const storage = createAuthStorage(secure)
  await storage.setItem(key, large)
  secure.failDeleteAfter(1)
  await assert.rejects(storage.removeItem(key), /Interrupted deletion/)
  assert.ok(secure.records.size > 0)
  assert.equal(await createAuthStorage(secure).getItem(key), null)
  assert.equal(secure.records.size, 0)
})

test('sign-out removes a queued write and parts left by an interrupted sign-in', async () => {
  const secure = bridge()
  const storage = createAuthStorage(secure)
  secure.failWriteAfter(2)
  await assert.rejects(storage.setItem(key, large), /Interrupted write/)
  assert.ok(secure.records.size > 0)
  await storage.removeItem(key)
  assert.equal(secure.records.size, 0)

  const write = storage.setItem(key, replacement)
  const signOut = storage.removeItem(key)
  await Promise.all([write, signOut])
  assert.equal(secure.records.size, 0)
  assert.equal(await storage.getItem(key), null)
})
