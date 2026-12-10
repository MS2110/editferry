import { PowerSyncDatabase } from '@powersync/web'
import * as current from 'editferry'
import * as baseline from 'editferry-baseline'

const scope = {
  project: 'persistence-fixture',
  actor: '10000000-0000-4000-8000-000000000001',
  workspace: '20000000-0000-4000-8000-000000000001',
  task: '30000000-0000-4000-8000-000000000001',
}
const originalLogin = '40000000-0000-4000-8000-000000000001'
const env = { scope, active: true, allowed: true, offline: false }
function login(id = originalLogin, lifetime = 3600, actor = scope.actor) {
  const exp = Math.floor(Date.now() / 1000) + lifetime
  env.auth = {
    user: { id: actor, last_sign_in_at: new Date(Date.now() - 60000).toISOString() },
    expires_at: exp,
    access_token: 'fixture.' + btoa(JSON.stringify({ session_id: id, exp })) + '.fixture',
  }
}
login()

async function open(old = false, selected = scope) {
  const sdk = old ? baseline : current
  const db = new PowerSyncDatabase({
    schema: sdk.taskSchema,
    database: { dbFilename: sdk.databaseName(selected), enableMultiTabs: false },
  })
  await db.waitForReady()
  const session = new sdk.TaskSession({
    db,
    scope: selected,
    windowMs: 15 * 60000,
    isCurrent: () => env.active,
    client: { auth: { getSession: async () => ({ data: { session: env.auth } }) } },
    operations: {
      access: async () => {
        if (env.offline) throw new Error('test outage')
        return env.allowed
      },
      rename: (_client, scope, id, edit) => env.rename(scope, id, edit),
    },
  })
  Object.assign(env, { db, session })
}

async function download(title, version) {
  // Populate only the downloaded projection, without generating a client-side CRUD item.
  await env.db.execute('INSERT OR REPLACE INTO ps_data__editferry_tasks (id, data) VALUES (?, ?)', [
    scope.task,
    JSON.stringify({ title, title_version: version }),
  ])
}

async function interruptMigration() {
  void env.db.writeTransaction(async (tx) => {
    await tx.execute('SELECT powersync_replace_schema(?)', [JSON.stringify(current.taskSchema.toJSON())])
    env.beforeCommit = true
    await new Promise(() => {})
  })
}
async function interruptSave() {
  const write = env.db.writeTransaction.bind(env.db)
  env.db.writeTransaction = (work) =>
    write(async (tx) => {
      await work(tx)
      env.beforeCommit = true
      await new Promise(() => {})
    })
  void env.session.save('Uncommitted replacement', 2)
}

Object.assign(env, {
  open,
  login,
  download,
  interruptMigration,
  interruptSave,
  rename: (...args) => window.authorizedRename(...args),
  queue: async () => (await env.db.getNextCrudTransaction())?.crud.map((entry) => entry.toJSON()) ?? [],
})
env.mountScreen = async (project, native) => (await import('./screen.jsx')).mountScreen(env, project, native)
window.fixture = env
