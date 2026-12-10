import React, { useCallback, useLayoutEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PowerSyncDatabase } from '@powersync/web'
import { createClient } from '@supabase/supabase-js'
import { createTaskRpcOperations, databaseName, taskSchema } from 'editferry'
import { useTaskEditor, webTaskPlatform } from 'editferry/react'

const { actor, workspace, tasks, endpoint } = window.setup
const project = location.origin
const client = createClient(project, 'loopback-fixture')
const operations = createTaskRpcOperations()
const views = new Map()
const databases = new Map()
function open(dbFilename) {
  const db = new PowerSyncDatabase({ schema: taskSchema, database: { dbFilename, enableMultiTabs: false } })
  databases.set(dbFilename, db)
  return db
}

function useScope(task) {
  const selectTask = useCallback(() => ({ project, workspace, task }), [task])
  const view = useTaskEditor({
    client, selectTask, open, platform: webTaskPlatform, operations, endpoint,
    windowMs: 15 * 60 * 1000,
  })
  useLayoutEffect(() => {
    views.set(task, view)
    return () => { views.delete(task) }
  }, [task, view])
  return view.row
}

function Foreground({ task }) {
  const row = useScope(task)
  const [draft, setDraft] = useState('')
  return <>
    <h1>{row.title ?? 'My tasks'}</h1>
    <label>Title draft <input value={draft} onChange={(event) => setDraft(event.target.value)} /></label>
    <output id="draft">{draft}</output>
  </>
}

function AssignedTask({ task, number }) {
  const row = useScope(task)
  return <li>Assigned task {number} · {row.status ?? row.access}</li>
}

function Screen() {
  const [hidden, setHidden] = useState(null)
  window.hideTask = setHidden
  return <>
    <Foreground task={tasks[0]} />
    <ol id="task-list" aria-label="Task list">
      {tasks.slice(1).map((task, index) => task === hidden
        ? <li key={task}>Assigned task {index + 1}</li>
        : <AssignedTask key={task} task={task} number={index + 1} />)}
      {Array.from({ length: 72 }, (_, index) => <li key={index}>List item {index + 1}</li>)}
    </ol>
  </>
}

window.fixture = {
  views,
  db: (task) => databases.get(databaseName({ project, actor, workspace, task })),
}
createRoot(document.getElementById('root')).render(<Screen />)
