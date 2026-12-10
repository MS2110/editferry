import React from 'react'
import { createRoot } from 'react-dom/client'
import { PilotApp } from '../../examples/shared/PilotApp.jsx'
import { pilot } from '../../examples/shared/workflow.js'
import { createNativeTaskPlatform, webTaskPlatform } from 'editferry/react'
import { SyncRollout, taskSchema } from 'editferry'
import { PowerSyncDatabase } from '@powersync/web'

export function mountScreen(fixture, project = 'screen-fixture', native) {
  const host = document.createElement('main')
  document.body.appendChild(host)
  let authChanged
  const client = {
    auth: {
      onAuthStateChange(fn) {
        authChanged = fn
        fn('INITIAL_SESSION', fixture.auth)
        return { data: { subscription: { unsubscribe() {} } } }
      },
      getSession: async () => ({ data: { session: fixture.auth } }),
    },
    rpc: () => ({ abortSignal: async () => ({ data: await screen.checkAccess() }) }),
  }
  const rollout = new SyncRollout({
    cached: { enabled: true, revision: 1 },
    readPolicy: async () => rollout.policy,
  })
  const screen = (fixture.screen = {
    rollout,
    snapshotReads: 0,
    checkAccess: async () => {
      if (!navigator.onLine) throw new Error('test outage')
      return true
    },
    authChanged: () => authChanged('TOKEN_REFRESHED', fixture.auth),
  })
  function open(dbFilename) {
    const db = new PowerSyncDatabase({ schema: taskSchema, database: { dbFilename, enableMultiTabs: false } })
    screen.db = db
    db.connect = async () => {
      await db.execute('INSERT OR REPLACE INTO ps_data__editferry_tasks (id,data) VALUES (?,?)', [
        pilot.task,
        JSON.stringify({ title: 'Foreground task', title_version: 1 }),
      ])
    }
    const read = db.readTransaction.bind(db)
    db.readTransaction = (work) => {
      screen.snapshotReads++
      screen.lastReadAt = performance.now()
      return read(work)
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
  const root = createRoot(host)
  root.render(
    <PilotApp
      client={client}
      open={open}
      platform={native ? createNativeTaskPlatform(native.appState, native.netInfo) : webTaskPlatform}
      url={project}
      endpoint="fixture"
      rollout={rollout}
    />,
  )
  screen.unmount = () => {
    root.unmount()
    host.remove()
  }
}
