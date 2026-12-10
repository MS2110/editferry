import React from 'react'
import { createRoot } from 'react-dom/client'
import { PowerSyncDatabase } from '@powersync/web'
import { taskSchema } from 'editferry'
import { createNativeTaskPlatform } from 'editferry/react'
import { createMobileClient } from '../../../../examples/mobile/supabase.mjs'
import { PilotApp } from '../../../../examples/shared/PilotApp.jsx'

const listeners = new Set()
const networkListeners = new Set()
const appState = {
  currentState: 'active',
  addEventListener(_event, listener) {
    listeners.add(listener)
    return { remove: () => listeners.delete(listener) }
  },
}
// Disposable browser profile stand-in for the three Expo SecureStore operations.
const secureStore = {
  async getItemAsync(key) { return localStorage.getItem(key) },
  async setItemAsync(key, value) { localStorage.setItem(key, value) },
  async deleteItemAsync(key) { localStorage.removeItem(key) },
}
const url = import.meta.env.VITE_SUPABASE_URL
const endpoint = import.meta.env.VITE_POWERSYNC_URL
const client = createMobileClient(url, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY, appState, secureStore)
const platform = createNativeTaskPlatform(appState, {
  addEventListener(listener) {
    networkListeners.add(listener)
    listener({ isConnected: localStorage.getItem('fixture-offline') !== 'yes' })
    return () => networkListeners.delete(listener)
  },
})

let signedIn, renewed, current, opens = 0, db
client.auth.onAuthStateChange((event, session) => {
  current = session
  if (event === 'SIGNED_IN') signedIn ??= session
  if (event === 'TOKEN_REFRESHED') renewed ??= session
})
function open(dbFilename) {
  opens++
  db = new PowerSyncDatabase({ schema: taskSchema, database: { dbFilename, enableMultiTabs: false } })
  return db
}
window.readTaskRows = () => db.getAll('SELECT * FROM editferry_tasks')
window.renewal = {
  setForeground(active) {
    appState.currentState = active ? 'active' : 'background'
    for (const listener of listeners) listener(appState.currentState)
  },
  setConnected(isConnected) {
    if (isConnected) localStorage.removeItem('fixture-offline')
    else localStorage.setItem('fixture-offline', 'yes')
    for (const listener of networkListeners) listener({ isConnected })
  },
  auth: () => ({ signedIn, renewed, current }),
  async task() {
    return db.readTransaction(async (tx) => ({
      opens,
      lease: await tx.get('SELECT checked, until, login FROM access WHERE id = ?', ['scope']),
      draft: await tx.getOptional('SELECT id, title, base, status, attempts FROM draft'),
      queued: (await tx.get('SELECT count(*) AS count FROM ps_crud')).count,
    }))
  },
}

createRoot(document.getElementById('root')).render(<PilotApp {...{ url, client, endpoint, open, platform }} />)
