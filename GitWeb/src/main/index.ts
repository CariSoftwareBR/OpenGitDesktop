import { registerIpcHandlers } from './ipc'
import { initAutoUpdater } from './updater'
import { getSettings, markFreshInstall, migrateLegacyAiLanguage } from './settings'
import { applyLanguagePreference } from './language'

/**
 * What the Electron main process did at launch, now run in the window's page
 * before the UI: the backend's handlers, then the updater.
 */
export async function startBackend(): Promise<void> {
  // Before any IPC handler or the updater can produce a message.
  try {
    await markFreshInstall()
    await migrateLegacyAiLanguage()
    applyLanguagePreference((await getSettings()).language)
  } catch (err) {
    console.error('Failed to load the language preference:', err)
  }

  registerIpcHandlers()
  initAutoUpdater()
}
