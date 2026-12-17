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

/**
 * The backend (src/main) is Node code that now runs in the Tauri webview:
 * its Node built-ins resolve to src/tauri/node, which does the same over the
 * Rust commands in src-tauri. The tests keep running it on real Node.
 */
const nodeShim = (name: string, file: string) => ({
  find: new RegExp(`^(node:)?${name}$`),
  replacement: resolve(__dirname, 'src/tauri/node', file)
})

export default defineConfig({
  root: 'src/renderer',
  base: './',
  // Tauri prints its own output; the dev server must stay on the port tauri.conf.json names.
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  resolve: {
    alias: [
      { find: '@renderer', replacement: resolve(__dirname, 'src/renderer/src') },
      { find: '@backend', replacement: resolve(__dirname, 'src/tauri/bootstrap.ts') },
      nodeShim('fs/promises', 'fs.ts'),
      nodeShim('fs', 'fs.ts'),
      nodeShim('path', 'path.ts'),
      nodeShim('os', 'os.ts'),
      nodeShim('child_process', 'childProcess.ts'),
      nodeShim('crypto', 'crypto.ts')
    ]
  },
  define: {
    // A production build replaces `process.env` with `{}`. The backend runs in
    // this page and hands process.env to git and the AI CLIs: without the real
    // one they started with no environment at all (no USERPROFILE, so git could
    // not find ~/.gitconfig). runtime.ts fills it in before the backend loads.
    'process.env': 'globalThis.process.env',
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __BUILD_COMMIT__: JSON.stringify(buildCommit())
  },
  build: {
    outDir: resolve(__dirname, 'out/renderer'),
    emptyOutDir: true,
    // Top-level await starts the backend before the UI (src/renderer/src/boot.ts).
    target: 'es2022'
  },
  plugins: [react(), tailwindcss()]
})
