// Only the upload-profile builds import this module. Both arms use the real SQLite and delivery path.
import { SqliteBucketStorage } from '@powersync/shared-internals'
import { TaskSession as Session } from '../../packages/editferry/index.js'
export * from '../../packages/editferry/index.js'

const nextCrudItem = SqliteBucketStorage.prototype.nextCrudItem
SqliteBucketStorage.prototype.nextCrudItem = function (...args) {
  window.timings.queueScans = (window.timings.queueScans ?? 0) + 1
  return nextCrudItem.apply(this, args)
}

export class TaskSession extends Session {
  constructor(options) {
    super(options)
    if (import.meta.env.USE_ENGINE_DEFAULT) {
      const connect = this.db.connect.bind(this.db)
      this.db.connect = ({ crudUploadThrottleMs, ...options }) => connect(options)
    }
  }

  async save(...args) {
    delete window.timings.projected
    await super.save(...args)
    window.timings.committed = performance.now()
  }

  async snapshot() {
    const row = await super.snapshot()
    const timings = window.timings
    if (!timings.projected && row.status === 'synced' && !row.waitingForServer && row.title === timings.expected) {
      timings.projected = performance.now()
    }
    return row
  }

  async upload() {
    window.timings.uploadStart = performance.now()
    await super.upload()
    window.timings.completed = performance.now()
  }
}
