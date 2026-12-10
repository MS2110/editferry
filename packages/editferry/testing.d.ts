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

/** Use a disposable task and inspect its completed download before the UI filters any fields. */
export function verifyDownloadScope<Viewer, Row>(fixture: {
  download(viewer: Viewer): Promise<Row[]>
  allowed: Viewer
  wrongWorkspace: Viewer
  unassigned: Viewer
  expectedRows: Row[]
}): Promise<void>

/** Drive the real device and a second client. Count receipts only for the test task. */
export function verifyOfflineRename(fixture: {
  title: string
  saveOffline(title: string): Promise<void>
  restartOffline(): Promise<void>
  expectPending(title: string): Promise<void>
  beforeReconnect?(): Promise<void>
  reconnectWithLostReply(): Promise<void>
  expectSynced(title: string): Promise<void>
  expectPeerTitle(title: string): Promise<void>
  readServer(): Promise<{ title: string; version: number; receipts: number }>
  readDelivery(): Promise<{ lostReply: boolean; attempts: number }>
  /** Match the pending edit across restart to its accepted receipt for the original actor. */
  operationTrace?: {
    readPendingId(): Promise<string | null | undefined>
    hasSyncedReceipt(operationId: string): Promise<boolean>
  }
}): Promise<void>
