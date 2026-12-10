import type { CommonPowerSyncDatabase } from '@powersync/common'
import type { AuthError, Session, SupabaseClient } from '@supabase/supabase-js'
import type { SyncRollout, SyncStatus, TaskOperations, TaskScope, TaskSnapshot } from './index.js'

export interface TaskEditorPlatform {
  isForeground(): boolean
  subscribeForeground(listener: (foreground: boolean) => void): () => void
  subscribeReconnect(listener: () => void): () => void
}
/** Browser visibility and reconnect events for a web or Electron renderer. */
export const webTaskPlatform: TaskEditorPlatform

type NetworkState = { isConnected?: boolean | null; isInternetReachable?: boolean | null }

/** Pass React Native's AppState and either NetInfo or Expo Network once at module scope. */
export function createNativeTaskPlatform(
  appState: {
    readonly currentState: string | null
    addEventListener(type: 'change', listener: (state: string) => void): { remove(): void }
  },
  network: {
    addEventListener(listener: (state: NetworkState) => void): () => void
  } | {
    getNetworkStateAsync(): Promise<NetworkState>
    addNetworkStateListener(listener: (state: NetworkState) => void): { remove(): void }
  },
): TaskEditorPlatform

export interface TaskEditorOptions<Client extends Pick<SupabaseClient, 'auth'>> {
  client: Client | null | undefined
  /** Select the task for this signed-in account. Return null while the editor is offscreen. */
  selectTask(session: Session): Omit<TaskScope, 'actor'> | null
  endpoint: string
  open(dbFilename: string): CommonPowerSyncDatabase
  platform: TaskEditorPlatform
  operations: TaskOperations<NoInfer<Client>>
  windowMs: number
  /** Maximum title length in Unicode code points. Defaults to 200. */
  maxTitleLength?: number
  rollout?: SyncRollout
}

export interface TaskEditorActions {
  /** Use as the React key of the component that owns the editable input. */
  readonly key: number
  save(title: string, seenVersion: number): Promise<void>
  retry(): Promise<void>
  discard(): Promise<void>
  syncStatus(): Promise<SyncStatus>
}

export interface TaskEditorState {
  /** Undefined during initial auth, null when signed out. */
  readonly session: Session | null | undefined
  readonly row: TaskSnapshot | { readonly access: 'checking' | 'unavailable'; readonly editing?: never }
  readonly connection: 'unavailable' | 'reconnecting' | null
  readonly editor: TaskEditorActions | null
  /** Check access again and refresh the view for the current foreground task. */
  refresh(): Promise<void>
  /** Hide the task immediately, close the handle and sign out on this device. */
  signOut(): Promise<{ error: AuthError | null }>
}

/** Drive one task editor from an existing Supabase client and explicit platform signals. */
export function useTaskEditor<Client extends Pick<SupabaseClient, 'auth'>>(
  options: TaskEditorOptions<Client>,
): TaskEditorState
