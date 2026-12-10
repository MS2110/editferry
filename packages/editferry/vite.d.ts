import type { Plugin, PluginOption } from 'vite'

export interface EditferryWebOptions {
  /** Pass the factory from vite-plugin-wasm. Vite calls it for the client and each worker. */
  wasm: () => Plugin
  /** Enable the built-in service worker for a public, static Vite HTML entry. */
  offline?: {
    entry: string
    /** Additional publicDir files, relative to that directory. */
    publicAssets?: readonly string[]
  }
}

export function editferryWeb(options: EditferryWebOptions): PluginOption[]
