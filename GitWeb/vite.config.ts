import { resolve } from 'path'
import { execFileSync } from 'child_process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/** The commit this build came from, for About's "git log -1" card; '' outside a checkout. */
function buildCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

export default defineConfig({
  root: 'src/renderer',
  base: './',
  // Tauri prints its own output; the dev server must stay on the port tauri.conf.json names.
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  resolve: {
    alias: [
      { find: '@renderer', replacement: resolve(__dirname, 'src/renderer/src') },
      { find: '@backend', replacement: resolve(__dirname, 'src/tauri/bootstrap.ts') }
    ]
  },
  define: {
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __BUILD_COMMIT__: JSON.stringify(buildCommit())
  },
  build: {
    outDir: resolve(__dirname, 'out/renderer'),
    emptyOutDir: true,
    // Top-level await installs window.api before the UI (src/renderer/src/boot.ts).
    target: 'es2022'
  },
  plugins: [react(), tailwindcss()]
})
