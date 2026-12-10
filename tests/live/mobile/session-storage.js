import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { createAuthStorage } from '../../../examples/mobile/auth-storage.mjs'

export async function checkMobileSessionStorage({ origin, publicKey }) {
  for (const [label, metadata] of [
    ['normal', {}],
    ['with user metadata', { bio: 'A synthetic profile for the task pilot. '.repeat(24) + '🚲'.repeat(48) }],
  ]) {
    const records = new Map()
    let largestAttempt = 0
    const secureStore = {
      async getItemAsync(key) {
        return records.get(key) ?? null
      },
      async setItemAsync(key, value) {
        const bytes = Buffer.byteLength(value)
        largestAttempt = Math.max(bytes, largestAttempt)
        if (bytes > 2048) throw new Error('The simulated SecureStore rejected an oversized write.')
        records.set(key, value)
      },
      async deleteItemAsync(key) {
        records.delete(key)
      },
    }
    const createAuth = (storage) => createClient(origin, publicKey, {
      auth: { storage, detectSessionInUrl: false, autoRefreshToken: false },
    }).auth
    const credentials = { email: randomUUID() + '@example.test', password: randomBytes(30).toString('hex') }
    const signup = createClient(origin, publicKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth
    const { error: signupError } = await signup.signUp({ ...credentials, options: { data: metadata } })
    assert.ok(!signupError, 'Could not create the synthetic mobile test account.')
    await signup.dispose()

    let auth = createAuth(createAuthStorage(secureStore))
    try {
      const signedIn = await auth.signInWithPassword(credentials)
      assert.ok(!signedIn.error && signedIn.data.session, 'Could not persist the local Auth sign-in.')
      const sessionBytes = Buffer.byteLength(JSON.stringify(signedIn.data.session))
      if (metadata.bio) assert.ok(sessionBytes > 2048, 'The metadata fixture should need multiple SecureStore entries.')

      async function restart() {
        await auth.dispose()
        auth = createAuth(createAuthStorage(secureStore))
        const result = await auth.getSession()
        assert.ok(!result.error, 'Could not read the local Auth session after restart.')
        return result.data.session
      }

      const restored = await restart()
      assert.ok(restored?.refresh_token === signedIn.data.session.refresh_token, 'Restart should restore the saved session.')
      const refreshed = await auth.refreshSession()
      assert.ok(!refreshed.error && refreshed.data.session?.user.id === restored.user.id,
        'Local Auth should refresh the restored session.')
      assert.ok(refreshed.data.session.refresh_token !== restored.refresh_token, 'Refresh should rotate the stored refresh token.')
      const reopened = await restart()
      assert.ok(reopened?.refresh_token === refreshed.data.session.refresh_token, 'Restart should restore the refreshed session.')
      const signedOut = await auth.signOut({ scope: 'local' })
      assert.ok(!signedOut.error, 'Could not sign out of local Auth.')
      assert.equal(records.size, 0, 'Sign-out should clear the stored Auth session.')
      assert.ok((await restart()) === null, 'Restart should remain signed out.')
      console.log(`PASS mobile Auth restart, refresh and sign-out (${label}): ${sessionBytes} bytes, largest SecureStore write ${largestAttempt} bytes`)
    } finally {
      await auth.dispose()
    }
  }
}
