/**
 * Under Tauri: loads the language the backend's messages render in and
 * installs `window.api` (src/preload). Outside Tauri — the browser preview —
 * it does nothing, and the renderer's stub takes over.
 */
import { isTauri } from '@tauri-apps/api/core'

export async function startTauriBackend(): Promise<void> {
  if (!isTauri()) return
  const { startBridge } = await import('./bridge')
  await startBridge()
  await import('../preload/index')
}
