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
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { openPath as openerOpenPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { runtime } from '../tauri/runtime'
import { tMain } from './i18n'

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
  isDestroyed: () => false
}

export const ipcMain = {
  handle(channel: string, listener: Handler): void {
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
    handlers.set(channel, listener)
  }
}

/** A catalog message the Rust backend names instead of writing (see src-tauri/src/error.rs). */
interface RustMessage {
  $t: string
  args: unknown[]
}

function isRustMessage(value: unknown): value is RustMessage {
  return typeof value === 'object' && value !== null && typeof (value as RustMessage).$t === 'string'
}

/** The message in the user's language: its path under `main` in the catalog, called with its arguments. */
function renderMessage({ $t: key, args }: RustMessage): string {
  const entry = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tMain())
  if (typeof entry === 'function') return String(entry(...(args ?? []).map(renderMessages)))
  return typeof entry === 'string' ? entry : key
}

/** Replaces every message in a result or an event by its text. */
export function renderMessages<T>(value: T): T {
  if (isRustMessage(value)) return renderMessage(value) as T
  if (Array.isArray(value)) return value.map(renderMessages) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderMessages(item)])) as T
  }
  return value
}

/**
 * A channel served by the Rust backend (src-tauri/src/ipc.rs). Its messages
 * are rendered here, and its errors rethrown as Error, as a TypeScript
 * handler's were.
 */
export async function invokeRust<T>(channel: string, ...args: unknown[]): Promise<T> {
  let result: unknown
  try {
    result = await invoke('ipc', { channel, args })
  } catch (err) {
    if (err instanceof Error) throw err
    if (isRustMessage(err)) throw new Error(renderMessage(err), { cause: err })
    const message = (err as { message?: unknown } | null)?.message
    throw new Error(typeof message === 'string' ? message : String(err), { cause: err })
  }
  return renderMessages(result) as T
}

export const ipcRenderer = {
  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = handlers.get(channel)
    if (!handler) return invokeRust(channel, ...args)
    return clone(await handler({ sender: webContents }, ...clone(args)))
  },
  on(channel: string, listener: RendererListener): void {
    rendererListeners.set(channel, [...(rendererListeners.get(channel) ?? []), listener])
    listenToRust(channel)
  },
  removeListener(channel: string, listener: RendererListener): void {
    const remaining = (rendererListeners.get(channel) ?? []).filter((l) => l !== listener)
    rendererListeners.set(channel, remaining)
    if (remaining.length === 0) stopListeningToRust(channel)
  }
}

// Events the Rust backend emits (Ctx::emit) reach the same listeners as the
// TypeScript backend's webContents.send, one subscription per channel.
const rustSubscriptions = new Map<string, Promise<UnlistenFn>>()

function listenToRust(channel: string): void {
  if (rustSubscriptions.has(channel)) return
  rustSubscriptions.set(
    channel,
    listen(channel, ({ payload }) => {
      const rendered = renderMessages(payload)
      for (const listener of rendererListeners.get(channel) ?? []) listener({}, rendered)
    })
  )
}

function stopListeningToRust(channel: string): void {
  const subscription = rustSubscriptions.get(channel)
  rustSubscriptions.delete(channel)
  void subscription?.then((unlisten) => unlisten())
}

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown): void {
    Object.assign(globalThis, { [key]: api })
  }
}
