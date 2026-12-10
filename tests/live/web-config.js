import { fileURLToPath } from 'node:url'
import webConfig from '../../examples/web/vite.config.js'

const entry = fileURLToPath(new URL('../../examples/web/main.jsx', import.meta.url))
const probe = '\0editferry-live-sqlite'

// Let the disposable client test read the SQLite table that backs the real screen.
export default {
  ...webConfig,
  plugins: [...webConfig.plugins, {
    name: 'live-sqlite-probe',
    enforce: 'pre',
    resolveId(source, importer) {
      if (importer === entry && source === '@powersync/web') return probe
    },
    load(id) {
      if (id !== probe) return
      return `
        import { PowerSyncDatabase as Database } from '@powersync/web'
        export class PowerSyncDatabase extends Database {
          constructor(options) {
            super(options)
            window.readTaskRows = () => this.getAll('SELECT * FROM editferry_tasks')
          }
        }
      `
    },
  }],
}
