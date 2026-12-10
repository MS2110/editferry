import { defineConfig } from 'vite'
import wasm from 'vite-plugin-wasm'
export default defineConfig({
  resolve: { alias: { 'react-native': 'react-native-web' } },
  plugins: [wasm()],
  worker: { format: 'es', plugins: () => [wasm()] },
  optimizeDeps: { exclude: ['@journeyapps/wa-sqlite', '@powersync/web'] },
})
