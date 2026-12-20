import { registerIpcHandlers } from './ipc'
import { getSettings } from './settings'
import { applyLanguagePreference } from './language'

/**
 * What the Electron main process did at launch, now run in the window's page
 * before the UI: the backend's handlers. The settings checks of a first
 * launch and the updater run in the Rust backend (lib.rs setup).
 */
export async function startBackend(): Promise<void> {
  // Before any IPC handler can produce a message.
  try {
    applyLanguagePreference((await getSettings()).language)
  } catch (err) {
    console.error('Failed to load the language preference:', err)
  }

  registerIpcHandlers()
}
