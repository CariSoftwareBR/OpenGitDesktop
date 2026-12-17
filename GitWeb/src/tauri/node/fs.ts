/**
 * Node's `fs/promises` (and the `constants` of `fs`) for the webview build,
 * over the fs_* commands in src-tauri/src/fsops.rs. Only what the backend
 * calls is here. Errors keep Node's `code`, which the backend branches on.
 */
import { invoke } from '@tauri-apps/api/core'
import { Buffer } from 'buffer'
import { dirname, resolve, toNamespacedPath } from './path'

type Encoding = 'utf8' | 'utf-8'
type Data = string | Uint8Array

interface NodeErrorPayload {
  code: string
  message: string
}

function toError(payload: unknown): Error {
  if (payload && typeof payload === 'object' && 'code' in payload) {
    const { code, message } = payload as NodeErrorPayload
    return Object.assign(new Error(message), { code })
  }
  return payload instanceof Error ? payload : new Error(String(payload))
}

async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (err) {
    throw toError(err)
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function encodingOf(options?: Encoding | { encoding?: Encoding | null } | null): Encoding | null {
  if (!options) return null
  return typeof options === 'string' ? options : (options.encoding ?? null)
}

export class Stats {
  readonly size: number
  readonly mtimeMs: number
  readonly mode: number
  readonly uid: number
  private readonly kind: { isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean }

  constructor(raw: { isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean; size: number; mtimeMs: number; mode: number; uid: number }) {
    this.size = raw.size
    this.mtimeMs = raw.mtimeMs
    this.mode = raw.mode
    this.uid = raw.uid
    this.kind = raw
  }

  get mtime(): Date {
    return new Date(this.mtimeMs)
  }

  isFile(): boolean {
    return this.kind.isFile
  }

  isDirectory(): boolean {
    return this.kind.isDirectory
  }

  isSymbolicLink(): boolean {
    return this.kind.isSymbolicLink
  }
}

export class Dirent {
  constructor(
    readonly name: string,
    private readonly kind: { isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean }
  ) {}

  isFile(): boolean {
    return this.kind.isFile
  }

  isDirectory(): boolean {
    return this.kind.isDirectory
  }

  isSymbolicLink(): boolean {
    return this.kind.isSymbolicLink
  }
}

export async function readFile(path: string, options?: Encoding | { encoding?: Encoding | null } | null): Promise<string | Buffer> {
  const bytes = await call<ArrayBuffer>('fs_read_file', { path, maxBytes: null })
  const encoding = encodingOf(options)
  // ignoreBOM keeps a leading BOM in the text, as Node does: dropping it would
  // strip it from every file read, edited and written back.
  return encoding ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : Buffer.from(bytes)
}

export async function writeFile(path: string, data: Data, options?: Encoding | { encoding?: Encoding; flag?: string }): Promise<void> {
  const flag = typeof options === 'object' ? options.flag : undefined
  const base64 = (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)).toString('base64')
  await call('fs_write_file', { path, data: base64, exclusive: flag === 'wx' })
}

/** Like Node, a recursive mkdir returns the first folder it created (`\\?\` form on Windows), if any. */
export async function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined> {
  const recursive = options?.recursive ?? false
  const firstCreated = recursive ? await firstMissingFolder(path) : undefined
  await call('fs_mkdir', { path, recursive, mode: options?.mode ?? null })
  return firstCreated === undefined ? undefined : toNamespacedPath(firstCreated)
}

async function firstMissingFolder(path: string): Promise<string | undefined> {
  let missing: string | undefined
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    const exists = await stat(dir).then(() => true, () => false)
    if (exists) return missing
    missing = dir
    if (dirname(dir) === dir) return missing
  }
}

export async function rename(from: string, to: string): Promise<void> {
  await call('fs_rename', { from, to })
}

export async function copyFile(from: string, to: string): Promise<void> {
  await call('fs_copy_file', { from, to })
}

// Node retries these on rm when maxRetries is set.
const RETRYABLE = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'])

export async function rm(
  path: string,
  options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }
): Promise<void> {
  const attempts = (options?.maxRetries ?? 0) + 1
  for (let attempt = 1; ; attempt++) {
    try {
      await call('fs_rm', { path, recursive: options?.recursive ?? false, force: options?.force ?? false })
      return
    } catch (err) {
      const code = (err as { code?: string }).code ?? ''
      if (attempt >= attempts || !RETRYABLE.has(code)) throw err
      await sleep((options?.retryDelay ?? 100) * attempt)
    }
  }
}

export async function rmdir(path: string): Promise<void> {
  await call('fs_rmdir', { path })
}

type RawEntry = { name: string; isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean }

export async function readdir(path: string, options?: { withFileTypes?: boolean }): Promise<string[] | Dirent[]> {
  const entries = await call<RawEntry[]>('fs_readdir', { path })
  return options?.withFileTypes ? entries.map((e) => new Dirent(e.name, e)) : entries.map((e) => e.name)
}

export async function stat(path: string): Promise<Stats> {
  return new Stats(await call('fs_stat', { path, follow: true }))
}

export async function lstat(path: string): Promise<Stats> {
  return new Stats(await call('fs_stat', { path, follow: false }))
}

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 }

export async function access(path: string, mode: number = constants.F_OK): Promise<void> {
  await call('fs_access', { path, executable: (mode & constants.X_OK) !== 0 })
}

export async function realpath(path: string): Promise<string> {
  return call<string>('fs_realpath', { path })
}

export async function mkdtemp(prefix: string): Promise<string> {
  return call<string>('fs_mkdtemp', { prefix })
}

/** Read-only handles, enough for reading a file's head. */
export async function open(path: string, flags: string = 'r'): Promise<{
  stat(): Promise<Stats>
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number; buffer: Uint8Array }>
  close(): Promise<void>
}> {
  if (flags !== 'r') throw new Error(`fs.open: only 'r' is supported, got '${flags}'`)
  const info = await stat(path)
  return {
    stat: async () => info,
    read: async (buffer, offset, length, position) => {
      const bytes = new Uint8Array(await call<ArrayBuffer>('fs_read_file', { path, maxBytes: position + length }))
      const slice = bytes.subarray(position, position + length)
      buffer.set(slice, offset)
      return { bytesRead: slice.length, buffer }
    },
    close: async () => undefined
  }
}

export default { readFile, writeFile, mkdir, rename, copyFile, rm, rmdir, readdir, stat, lstat, access, realpath, mkdtemp, open, constants }
