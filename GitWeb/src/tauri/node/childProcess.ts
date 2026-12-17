/**
 * Node's `child_process` for the webview build, over process_spawn in
 * src-tauri/src/process.rs. Only the shape the backend uses: output arrives
 * as UTF-8 text, and stdin is whatever was written before the next microtask
 * (every caller writes and ends it right after spawn), then closed.
 */
import { Channel, invoke } from '@tauri-apps/api/core'
import { Emitter } from './events'

type ProcessEvent =
  | { event: 'stdout'; data: string }
  | { event: 'stderr'; data: string }
  | { event: 'exit'; data: { code: number | null; signal: string | null } }

interface SpawnOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  windowsHide?: boolean
}

class OutputStream extends Emitter {
  setEncoding(): this {
    return this
  }
}

class InputStream extends Emitter {
  private chunks: string[] = []
  ended = false

  write(chunk: string | Uint8Array): boolean {
    if (!this.ended) this.chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
    return true
  }

  end(chunk?: string | Uint8Array): void {
    if (chunk != null) this.write(chunk)
    this.ended = true
  }

  take(): string | null {
    return this.chunks.length > 0 ? this.chunks.join('') : null
  }
}

export class ChildProcess extends Emitter {
  pid: number | undefined = undefined
  exitCode: number | null = null
  killed = false
  readonly stdin = new InputStream()
  readonly stdout = new OutputStream()
  readonly stderr = new OutputStream()
  private pendingKill = false

  constructor(file: string, args: string[], options: SpawnOptions) {
    super()
    // Deferred so the caller can write stdin and attach listeners first, as with Node.
    queueMicrotask(() => void this.start(file, args, options))
  }

  private async start(file: string, args: string[], options: SpawnOptions): Promise<void> {
    const channel = new Channel<ProcessEvent>()
    // Tauri's Channel has no addEventListener: onmessage is its only hook.
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    channel.onmessage = (message) => {
      if (message.event === 'stdout') this.stdout.emit('data', message.data)
      else if (message.event === 'stderr') this.stderr.emit('data', message.data)
      else {
        this.exitCode = message.data.code
        this.emit('exit', message.data.code, message.data.signal)
        this.emit('close', message.data.code, message.data.signal)
      }
    }
    const env = options.env
      ? Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
      : null
    try {
      this.pid = await invoke<number>('process_spawn', {
        program: file,
        args,
        cwd: options.cwd ?? null,
        env,
        stdin: this.stdin.take(),
        onEvent: channel
      })
    } catch (payload) {
      const { code, message } = (payload ?? {}) as { code?: string; message?: string }
      const error = Object.assign(new Error(message ?? `spawn ${file} failed`), {
        code: code ?? 'EIO',
        syscall: `spawn ${file}`,
        path: file,
        spawnargs: args
      })
      this.emit('error', error)
      this.emit('close', -1, null)
      return
    }
    this.emit('spawn')
    if (this.pendingKill) this.kill()
  }

  kill(_signal?: string): boolean {
    this.killed = true
    if (this.pid === undefined) {
      this.pendingKill = true
      return true
    }
    void invoke('process_kill', { pid: this.pid })
    return true
  }
}

export function spawn(file: string, args: string[] = [], options: SpawnOptions = {}): ChildProcess {
  return new ChildProcess(file, args, options)
}

/** `execFile` with a callback, as diagnostics.ts calls it. */
export function execFile(
  file: string,
  args: string[],
  options: SpawnOptions & { timeout?: number },
  callback: (error: (Error & { code?: unknown }) | null, stdout: string, stderr: string) => void
): ChildProcess {
  const child = spawn(file, args, options)
  let stdout = ''
  let stderr = ''
  let done = false
  const finish = (error: (Error & { code?: unknown }) | null): void => {
    if (done) return
    done = true
    clearTimeout(timer)
    callback(error, stdout, stderr)
  }
  const timer = options.timeout
    ? setTimeout(() => {
        child.kill()
        finish(Object.assign(new Error(`${file} timed out`), { code: 'ETIMEDOUT' }))
      }, options.timeout)
    : undefined
  child.stdout.on('data', (chunk: string) => (stdout += chunk))
  child.stderr.on('data', (chunk: string) => (stderr += chunk))
  child.on('error', (err: Error) => finish(err))
  child.on('close', (code: number | null) =>
    finish(code === 0 ? null : Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}\n${stderr}`), { code }))
  )
  return child
}

export default { spawn, execFile }
