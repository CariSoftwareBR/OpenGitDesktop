/**
 * The desktop APIs the backend used from Electron, now over Tauri. The names
 * and shapes stay Electron's, so the modules that call them did not change.
 *
 * There is a single process now: the backend runs in the window's own
 * JavaScript, and ipcMain/ipcRenderer are an in-page channel between it and
 * preload's `window.api`. Arguments and results are still cloned, as Electron
 * did, so neither side can change an object the other one holds.
 */
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { openPath as openerOpenPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification'
import { Buffer } from 'buffer'
import { runtime } from '../tauri/runtime'

type PathName = 'userData' | 'appData' | 'home' | 'temp'

export const app = {
  getPath(name: PathName): string {
    const info = runtime()
    switch (name) {
      case 'userData':
        return info.userDataDir
      case 'appData':
        return info.appDataDir
      case 'home':
        return info.homeDir
      case 'temp':
        return info.tempDir
    }
  },
  getVersion: (): string => runtime().version,
  get isPackaged(): boolean {
    return runtime().isPackaged
  },
  getLocale: (): string => globalThis.navigator?.language ?? 'en-US',
  getPreferredSystemLanguages: (): string[] => [...(globalThis.navigator?.languages ?? [])]
}

export const shell = {
  trashItem: (path: string): Promise<void> => invoke('fs_trash', { path }),
  /** Resolves to '' or to the error message, as Electron's does. */
  openPath: (path: string): Promise<string> =>
    openerOpenPath(path).then(
      () => '',
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    ),
  showItemInFolder: (path: string): void => {
    void revealItemInDir(path)
  },
  openExternal: (url: string): Promise<void> => openUrl(url)
}

interface OpenDialogOptions {
  properties?: string[]
}

async function showOpenDialog(
  ...args: [OpenDialogOptions] | [unknown, OpenDialogOptions]
): Promise<{ canceled: boolean; filePaths: string[] }> {
  const options = (args.length === 2 ? args[1] : args[0]) as OpenDialogOptions
  const directory = options.properties?.includes('openDirectory') ?? false
  const picked = await openDialog({ directory, multiple: false })
  const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked]
  return { canceled: paths.length === 0, filePaths: paths }
}

export const dialog = { showOpenDialog }

/** OS-protected encryption for credentials.ts; see src-tauri/src/secrets.rs. */
export const safeStorage = {
  isAsyncEncryptionAvailable: (): Promise<boolean> => invoke<boolean>('secrets_available'),
  getSelectedStorageBackend: (): string => 'os_keyring',
  async encryptStringAsync(plain: string): Promise<Buffer> {
    return Buffer.from(await invoke<string>('secrets_encrypt', { plain }), 'base64')
  },
  decryptStringAsync(blob: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
    return invoke('secrets_decrypt', { blob: blob.toString('base64'), userData: runtime().userDataDir })
  }
}

// --- In-page IPC -------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (event: IpcMainInvokeEvent, ...args: any[]) => unknown
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RendererListener = (event: IpcRendererEvent, ...args: any[]) => void

const handlers = new Map<string, Handler>()
const rendererListeners = new Map<string, RendererListener[]>()

export interface WebContents {
  send(channel: string, ...args: unknown[]): void
  isDestroyed(): boolean
  getZoomFactor(): number
  capturePage(rect: { x: number; y: number; width: number; height: number }): Promise<{ toDataURL(): string }>
}

export interface IpcMainInvokeEvent {
  sender: WebContents
}

export type IpcRendererEvent = Record<string, never>

const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value))

const webContents: WebContents = {
  send(channel, ...args) {
    const payload = clone(args)
    // Delivered later, as a message from another process would be.
    setTimeout(() => {
      for (const listener of rendererListeners.get(channel) ?? []) listener({}, ...payload)
    }, 0)
  },
  isDestroyed: () => false,
  getZoomFactor: () => 1,
  // No page capture in the webview: callers (the chat's dust effect) skip it.
  capturePage: () => Promise.reject(new Error('Captura de página indisponível.'))
}

export const ipcMain = {
  handle(channel: string, listener: Handler): void {
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
    handlers.set(channel, listener)
  }
}

/**
 * A channel already moved to the Rust backend (src-tauri/src/ipc.rs). Its
 * errors arrive as text and are rethrown as Error, as a TypeScript handler's were.
 */
export async function invokeRust<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return await invoke<T>('ipc', { channel, args })
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err))
  }
}

export const ipcRenderer = {
  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = handlers.get(channel)
    if (!handler) return invokeRust(channel, ...args)
    return clone(await handler({ sender: webContents }, ...clone(args)))
  },
  on(channel: string, listener: RendererListener): void {
    rendererListeners.set(channel, [...(rendererListeners.get(channel) ?? []), listener])
  },
  removeListener(channel: string, listener: RendererListener): void {
    rendererListeners.set(
      channel,
      (rendererListeners.get(channel) ?? []).filter((l) => l !== listener)
    )
  }
}

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown): void {
    Object.assign(globalThis, { [key]: api })
  }
}

// --- The window ----------------------------------------------------------------

const mainWindow = {
  webContents,
  isDestroyed: (): boolean => false,
  isMinimized: (): boolean => false,
  restore(): void {
    void getCurrentWindow().unminimize()
  },
  show(): void {
    void getCurrentWindow().show()
  },
  focus(): void {
    void getCurrentWindow().setFocus()
  }
}

export type BrowserWindow = typeof mainWindow

export const BrowserWindow = {
  getAllWindows: (): BrowserWindow[] => [mainWindow],
  fromWebContents: (_contents: WebContents): BrowserWindow => mainWindow
}

// --- Notifications ---------------------------------------------------------------

/**
 * Electron's Notification over the notification plugin. On desktop the plugin
 * reports no clicks, so 'click' never fires and the app is not brought forward.
 */
export class Notification {
  private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>()

  constructor(private readonly options: { title: string; body: string }) {}

  static isSupported(): boolean {
    return true
  }

  on(event: 'close' | 'failed' | 'click', listener: (...args: unknown[]) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
    return this
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }

  show(): void {
    void (async () => {
      try {
        let granted = await isPermissionGranted()
        if (!granted) granted = (await requestPermission()) === 'granted'
        if (granted) sendNotification(this.options)
        this.emit('close')
      } catch (err) {
        this.emit('failed', {}, err instanceof Error ? err.message : String(err))
      }
    })()
  }
}
