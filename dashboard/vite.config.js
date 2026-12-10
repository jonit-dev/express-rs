import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const results = path.resolve(import.meta.dirname, '../bench/results')

// bench/results/*.json lives outside this folder: let the dev server read it and reload when a bench run adds a file.
const reloadOnResults = {
  name: 'reload-on-bench-results',
  configureServer(server) {
    server.watcher.add(results)
    const reload = (file) => file.startsWith(results) && server.ws.send({ type: 'full-reload' })
    server.watcher.on('add', reload).on('change', reload).on('unlink', reload)
  },
}

export default defineConfig({ plugins: [react(), reloadOnResults], server: { fs: { allow: ['..'] } } })
