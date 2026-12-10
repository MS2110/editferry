import { createClient } from '@supabase/supabase-js'
import { createAuthStorage } from './auth-storage.mjs'

export function createMobileClient(url, key, appState, secureStore) {
  const client = createClient(url, key, {
    auth: { storage: createAuthStorage(secureStore), detectSessionInUrl: false, autoRefreshToken: false },
  })
  // The sample owns one Auth client for the lifetime of the app.
  let transition = Promise.resolve()
  function setForeground(state) {
    transition = transition.then(() => state === 'active'
      ? client.auth.startAutoRefresh()
      : client.auth.stopAutoRefresh())
  }
  appState.addEventListener('change', setForeground)
  setForeground(appState.currentState)
  return client
}
