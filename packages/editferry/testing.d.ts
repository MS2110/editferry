import type { TaskOperations, TaskScope } from './index.js'

/** Mutates a disposable task; pass its authorized client, an unassigned account and a fresh valid title. */
export function verifyRenameContract<Client>(fixture: {
  client: Client
  scope: TaskScope
  unassigned: { client: Client; actor: string }
  operations: TaskOperations<Client>
  readServerTitle(): Promise<{ title: string; version: number }>
  title: string
}): Promise<void>
