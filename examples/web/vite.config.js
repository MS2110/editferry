import { defineConfig } from 'vite'
import wasm from 'vite-plugin-wasm'
import { editferryWeb } from 'editferry/vite'

export default defineConfig({
  plugins: [editferryWeb({ wasm, offline: { entry: 'index.html' } })],
})
