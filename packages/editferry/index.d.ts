import type { CommonPowerSyncDatabase, Schema } from '@powersync/common'
import type { SupabaseClient } from '@supabase/supabase-js'

export interface TaskScope {
  readonly project: string
  readonly actor: string
  readonly workspace: string
  readonly task: string
}

export type RenameOutcome =
  | { status: 'synced' | 'conflict'; version: number }
  | { status: 'rejected'; version?: number }
  | { status: 'denied' }

export interface TaskOperations<Client> {
  access(client: Client, scope: TaskScope): Promise<boolean>
  rename(
    client: Client,
    scope: TaskScope,
    operationId: string,
    edit: { base: number; title: string },
  ): Promise<RenameOutcome>
}

/** Call Supabase functions with the argument names and results of the task-title contract. */
export function createTaskRpcOperations(names?: {
  access?: string
  rename?: string
}): TaskOperations<Pick<SupabaseClient, 'rpc'>>

export interface RolloutPolicy {
  readonly enabled: boolean
  readonly revision: number
}

export class SyncRollout {
  constructor(options: { readPolicy: () => Promise<RolloutPolicy>; cached?: RolloutPolicy })
  readonly policy: RolloutPolicy | null
  update(policy: RolloutPolicy): void
  refresh(): Promise<RolloutPolicy>
}

export type EditingState = 'enabled' | 'paused' | 'check-required'

export type SyncStatus = {
  editing: EditingState
  failure: 'access-check' | 'rollout-check' | 'upload' | null
} & (
  | { access: 'locked' | 'denied' }
  | {
      access: 'open'
      state: 'idle' | 'pending' | 'synced' | 'conflict' | 'rejected' | 'paused' | 'incompatible'
      operationId: string | null
      pendingSince: number | null
      attempts: number
      lastSyncedAt: number | null
    }
)

export type TaskSnapshot = { editing?: EditingState } & (
  | { access: 'locked' }
  | { access: 'denied'; purgePending?: boolean }
  | { access: 'open'; expiresAt: number; status: 'loading' }
  | {
      access: 'open'
      expiresAt: number
      status: 'synced' | 'pending' | 'conflict' | 'rejected' | 'paused' | 'incompatible'
      title: string
      version: number
      serverTitle?: string
      waitingForServer?: boolean
    }
)

export const taskSchema: Schema
export function databaseName(scope: TaskScope): string

export class TaskSession<Client extends Pick<SupabaseClient, 'auth'>> {
  constructor(options: {
    db: CommonPowerSyncDatabase
    client: Client
    scope: TaskScope
    endpoint: string
    operations: TaskOperations<Client>
    windowMs: number
    /** Maximum title length in Unicode code points. Defaults to 200. Supply a positive safe integer. */
    maxTitleLength?: number
    isCurrent: () => boolean
    rollout?: SyncRollout
  })
  refresh(): Promise<void>
  /** Listen for changes to task data, access or rollout. Unsubscribe directly or close the session. */
  onSnapshotChange(listener: () => void): () => void
  snapshot(): Promise<TaskSnapshot>
  syncStatus(): Promise<SyncStatus>
  save(title: string, seenVersion: number): Promise<void>
  retry(): Promise<void>
  discard(): Promise<void>
  close(): Promise<void>
}
