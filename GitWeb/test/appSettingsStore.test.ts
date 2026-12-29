import { expect, it, vi } from 'vitest'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../src/shared/settings'

// The backend's settings.json, with the answers held back by the test.
let stored: AppSettings = { ...DEFAULT_APP_SETTINGS }
const waiting: (() => void)[] = []
const setAppSettings = vi.fn(
  (partial: Partial<AppSettings>) =>
    new Promise<AppSettings>((resolve) => {
      waiting.push(() => {
        stored = { ...stored, ...partial }
        resolve(stored)
      })
    })
)
vi.stubGlobal('window', { api: { settings: { setAppSettings, get: async () => stored, getSystemLocale: async () => 'pt-BR' } } })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })

const { useAppSettingsStore } = await import('../src/renderer/src/store/appSettingsStore')

it('keeps both changes when two updates overlap', async () => {
  const { updateSettings } = useAppSettingsStore.getState()
  const first = updateSettings({ colorScheme: 'light' })
  const second = updateSettings({ commitAndPush: true })
  // Whatever is waiting is answered newest first, as the backend's threads may do.
  while (setAppSettings.mock.calls.length < 2 || waiting.length > 0) {
    waiting.pop()?.()
    await new Promise((resolve) => setTimeout(resolve))
  }
  await Promise.all([first, second])
  expect(useAppSettingsStore.getState().settings).toMatchObject({ colorScheme: 'light', commitAndPush: true })
})
