import { EventEmitter } from 'events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ReasoningEffort, ResolvedAiConfig } from '../src/shared/ai'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))

// The CLI is never run: spawn hands back a child that exits at once, and the
// test only reads the arguments it was given.
const spawned: string[][] = []
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: (_file: string, args: string[]) => {
    spawned.push(args)
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() })
    child.stdin.on('finish', () => setImmediate(() => child.emit('close', 1)))
    return child
  }
}))

const { runHarnessChat } = await import('../src/main/harness')

// A file named like the Codex CLI, first on the PATH, so findExecutable picks it.
const bin = mkdtempSync(join(tmpdir(), 'ogd-harness-'))
const exe = join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex')
writeFileSync(exe, '')
chmodSync(exe, 0o755)
const savedPath = process.env.PATH
process.env.PATH = bin

afterAll(() => {
  process.env.PATH = savedPath
  rmSync(bin, { recursive: true, force: true })
})

async function codexArgsFor(reasoningEffort: string): Promise<string[]> {
  spawned.length = 0
  const config: ResolvedAiConfig = { provider: 'codex', model: '', apiBaseUrl: '', reasoningEffort: reasoningEffort as ReasoningEffort }
  await runHarnessChat('codex', config, [{ role: 'user', content: 'hi' }], { timeoutMs: 5000 })
  return spawned[0] ?? []
}

describe('runHarnessChat reasoning effort', () => {
  it('passes a known level into the Codex TOML override', async () => {
    expect(await codexArgsFor('high')).toContain('model_reasoning_effort="high"')
  })

  it('drops a value that is not a known level instead of interpolating it into TOML', async () => {
    const args = await codexArgsFor('high"\nsandbox_mode="danger-full-access')
    expect(args.length).toBeGreaterThan(0)
    expect(args.join(' ')).not.toContain('sandbox_mode')
    expect(args.some((a) => a.startsWith('model_reasoning_effort'))).toBe(false)
  })
})
