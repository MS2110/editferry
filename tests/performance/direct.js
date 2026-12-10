export { createTaskRpcOperations } from '../../packages/editferry/task-rpc.js'

// The same PilotApp expects a task handle. The direct host reads via RLS and waits
// for the authorized RPC before reflecting a save. Only the open screen is cached.
export const databaseName = ({ actor, workspace, task }) => [actor, workspace, task].join('/')
export const taskSchema = undefined
export class PowerSyncDatabase {}

export class TaskSession {
  constructor({ client, scope, operations }) {
    Object.assign(this, { client, scope, operations })
    this.row = { access: 'locked' }
  }

  async refresh() {
    this.row = { access: 'locked' }
    const { data, error } = await this.client
      .from('editferry_tasks')
      .select('title,title_version')
      .eq('workspace_id', this.scope.workspace)
      .eq('id', this.scope.task)
      .maybeSingle()
    if (error) throw Error('Could not read the task.')
    this.row = data
      ? { access: 'open', status: 'synced', title: data.title, version: data.title_version }
      : { access: 'denied' }
  }

  async save(title, base) {
    const value = title.trim()
    const result = await this.operations.rename(this.client, this.scope, crypto.randomUUID(), {
      title: value,
      base,
    })
    if (result.status !== 'synced') throw Error('The task rename was not accepted.')
    this.row = { ...this.row, title: value, version: result.version }
  }

  snapshot() {
    return this.row
  }
  onSnapshotChange() {
    // The host redraws after each direct read and save. This handle has no background writer.
    return () => {}
  }
  syncStatus() {
    return { access: this.row.access }
  }
  close() {}
}
