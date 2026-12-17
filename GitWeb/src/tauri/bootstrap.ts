/**
 * Under Tauri: fills in the Node globals, starts the backend (src/main) in
 * this page and installs `window.api` (src/preload). Outside Tauri — the
 * browser preview — it does nothing, and the renderer's stub takes over.
 * Every import is dynamic so `process` exists before any backend module runs.
 */
import { isTauri } from '@tauri-apps/api/core'

export async function startTauriBackend(): Promise<void> {
  if (!isTauri()) return
  const { initRuntime } = await import('./runtime')
  await initRuntime()
  const { startBackend } = await import('../main/index')
  await startBackend()
  await import('../preload/index')
}
