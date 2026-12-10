import React from 'react'
import { createRoot } from 'react-dom/client'
import { PilotApp } from '../../examples/shared/PilotApp.jsx'
import { pilot } from '../../examples/shared/workflow.js'
import { taskSchema } from 'editferry'
import { PowerSyncDatabase } from '@powersync/web'

export function mountScreen(fixture) {
  const host = document.createElement('main')
  document.body.appendChild(host)
  const client = {
    auth: {
      onAuthStateChange(fn) {
        fn('INITIAL_SESSION', fixture.auth)
        return { data: { subscription: { unsubscribe() {} } } }
      },
      getSession: async () => ({ data: { session: fixture.auth } }),
    },
    rpc: () => ({ abortSignal: async () => ({ data: true }) }),
  }
  function open(dbFilename) {
    const db = new PowerSyncDatabase({ schema: taskSchema, database: { dbFilename, enableMultiTabs: false } })
    db.connect = async () => {
      await db.execute('INSERT OR REPLACE INTO ps_data__editferry_tasks (id,data) VALUES (?,?)', [
        pilot.task,
        JSON.stringify({ title: 'Foreground task', title_version: 1 }),
      ])
    }
    const write = db.writeTransaction.bind(db)
    db.writeTransaction = (work) =>
      write(async (tx) => {
        const result = await work(tx)
        if (fixture.failWrites) throw Error('injected quota failure')
        return result
      })
    return db
  }
  createRoot(host).render(
    <PilotApp client={client} open={open} listen={() => () => {}} url="screen-fixture" endpoint="fixture" />,
  )
}
