import React from 'react'
import { createRoot } from 'react-dom/client'
import { createClient } from '@supabase/supabase-js'
import { PowerSyncDatabase } from '@powersync/web'
import { taskSchema } from 'editferry'
import { PilotApp } from '../shared/PilotApp.jsx'
import { edgeOperations } from '../shared/workflow.js'

// An installed build precaches only its static shell. Auth and task traffic use the network.
if (import.meta.env.PROD && ['http:', 'https:'].includes(location.protocol) && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js')
}
const url = import.meta.env.VITE_SUPABASE_URL
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY
const endpoint = import.meta.env.VITE_POWERSYNC_URL
const taskOperations = import.meta.env.VITE_EDITFERRY_RENAME_TRANSPORT === 'edge' ? edgeOperations : undefined
const client = url && key && createClient(url, key)
const open = (dbFilename) =>
  new PowerSyncDatabase({ schema: taskSchema, database: { dbFilename, enableMultiTabs: false } })
function listen(wake) {
  const visible = () => {
    if (!document.hidden) wake()
  }
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', visible)
  return () => {
    window.removeEventListener('online', wake)
    document.removeEventListener('visibilitychange', visible)
  }
}
createRoot(document.getElementById('root')).render(
  <PilotApp {...{ url, endpoint, client, open, listen, taskOperations }} />,
)
