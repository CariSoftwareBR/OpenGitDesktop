import { check, type Update } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'
import { app, BrowserWindow } from './desktop'
import type { UpdateStatus } from '../shared/updates'
import { tMain } from './i18n'

const UPDATE_OWNER = 'CariSoftwareBR'
const UPDATE_REPO = 'OpenGitDesktop'

// The feed is the latest.json each release carries, signed with the key whose
// public half is in src-tauri/tauri.conf.json (plugins.updater). The releases
// repo is public, so no token is needed nor sent.

let currentStatus: UpdateStatus = { state: 'idle' }
/** The update found by the last check, kept for download and install. */
let pending: Update | null = null
let initialized = false

function isUpdateInProgress(status: UpdateStatus): boolean {
  return status.state === 'checking' || status.state === 'available' || status.state === 'downloading'
}

function broadcast(status: UpdateStatus): void {
  currentStatus = status
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('app:update-status', status)
    }
  }
}

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  // No release yet, or one published without latest.json.
  if (/404|not found|Could not fetch a valid release JSON/i.test(raw)) {
    return tMain().updater.releasesUnavailable(`${UPDATE_OWNER}/${UPDATE_REPO}`)
  }
  return raw
}

export function getUpdateStatus(): UpdateStatus {
  return currentStatus
}

export function initAutoUpdater(): void {
  if (initialized) return
  initialized = true

  if (!app.isPackaged) {
    currentStatus = {
      state: 'disabled',
      reason: tMain().updater.onlyInstalled
    }
    return
  }

  // Quiet check at startup and then every 10 minutes: the app stays open for
  // hours, and a release published meanwhile only showed after a restart.
  // Once one is downloaded there is nothing left to look for.
  // The user can also trigger it from About.
  const quietCheck = (): void => {
    if (currentStatus.state === 'downloaded') return
    void checkForUpdates().catch(() => {
      // Errors already flow through the returned status.
    })
  }
  setTimeout(quietCheck, 8_000)
  setInterval(quietCheck, 10 * 60_000)
}

/** Downloads the update found, broadcasting progress; installs nothing yet. */
async function download(update: Update): Promise<void> {
  const target = { version: update.version, releaseNotes: update.body?.trim() || null }
  let total = 0
  let transferred = 0
  const startedAt = Date.now()
  try {
    await update.download((event) => {
      if (event.event === 'Started') total = event.data.contentLength ?? 0
      if (event.event !== 'Progress') return
      transferred += event.data.chunkLength
      const seconds = Math.max((Date.now() - startedAt) / 1000, 0.001)
      broadcast({
        state: 'downloading',
        percent: total > 0 ? (transferred / total) * 100 : 0,
        bytesPerSecond: transferred / seconds,
        transferred,
        total,
        ...target
      })
    })
    broadcast({ state: 'downloaded', ...target })
  } catch (err) {
    broadcast({ state: 'error', message: formatError(err) })
  }
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  if (!app.isPackaged) {
    const status: UpdateStatus = {
      state: 'disabled',
      reason: tMain().updater.onlyInstalled
    }
    broadcast(status)
    return status
  }

  // A check or download is already running — return its current status
  // instead of starting a redundant, racing second one.
  if (isUpdateInProgress(currentStatus)) return currentStatus

  try {
    broadcast({ state: 'checking' })
    const update = await check()
    if (!update) {
      broadcast({ state: 'not-available', version: app.getVersion() })
      return currentStatus
    }
    pending = update
    broadcast({
      state: 'available',
      version: update.version,
      releaseName: null,
      releaseNotes: update.body?.trim() || null
    })
    // Downloads on its own, as before; the status follows it.
    void download(update)
    return currentStatus
  } catch (err) {
    const status: UpdateStatus = { state: 'error', message: formatError(err) }
    broadcast(status)
    return status
  }
}

export function quitAndInstall(): void {
  if (!app.isPackaged || !pending || currentStatus.state !== 'downloaded') return
  const update = pending
  // On Windows the installer closes the app itself; elsewhere it is relaunched.
  void update
    .install()
    .then(() => relaunch())
    .catch((err: unknown) => broadcast({ state: 'error', message: formatError(err) }))
}
