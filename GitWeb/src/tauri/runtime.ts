/**
 * The backend in src/main was written for Node and reads `process` and
 * `Buffer` as globals. In the Tauri webview neither exists, so they are filled
 * in here from what the Rust side reports, before any backend module loads.
 */
import { invoke } from '@tauri-apps/api/core'
import { Buffer } from 'buffer'

export interface Runtime {
  platform: 'win32' | 'darwin' | 'linux'
  arch: string
  pid: number
  uid: number | null
  cwd: string
  env: Record<string, string>
  homeDir: string
  tempDir: string
  appDataDir: string
  userDataDir: string
  version: string
  isPackaged: boolean
}

let current: Runtime | null = null

export function runtime(): Runtime {
  if (!current) throw new Error('Tauri runtime not initialized: call initRuntime() first.')
  return current
}

export async function initRuntime(): Promise<Runtime> {
  if (current) return current
  const info = await invoke<Runtime>('runtime_info')
  current = info
  // Windows env names are case-insensitive: `process.env.Path` and `.PATH` are one.
  const env = info.platform === 'win32' ? caseInsensitiveEnv(info.env) : { ...info.env }
  const processShim = {
    platform: info.platform,
    arch: info.arch,
    pid: info.pid,
    env,
    versions: {},
    cwd: () => info.cwd,
    getuid: info.uid === null ? undefined : () => info.uid as number
  }
  Object.assign(globalThis, { process: processShim, Buffer })
  return info
}

function caseInsensitiveEnv(source: Record<string, string>): Record<string, string> {
  const target: Record<string, string> = { ...source }
  const find = (name: string): string | undefined =>
    Object.keys(target).find((key) => key.toLowerCase() === name.toLowerCase())
  return new Proxy(target, {
    get: (obj, name) => (typeof name === 'string' ? obj[find(name) ?? name] : undefined),
    set: (obj, name, value) => {
      if (typeof name === 'string') obj[find(name) ?? name] = String(value)
      return true
    },
    has: (obj, name) => typeof name === 'string' && find(name) !== undefined,
    deleteProperty: (obj, name) => {
      if (typeof name === 'string') {
        const key = find(name)
        if (key) delete obj[key]
      }
      return true
    }
  })
}
