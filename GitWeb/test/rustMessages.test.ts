import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { getMessages, type Locale } from '../src/shared/i18n'

// The Rust backend names catalog messages with msg!("path.under.main", args…)
// and src/main/desktop.ts renders them. A path that does not exist, or a
// different number of arguments, would reach the user as a bare key.

const SRC = join(__dirname, '..', 'src-tauri', 'src')

function rustFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? rustFiles(join(dir, entry.name)) : entry.name.endsWith('.rs') ? [join(dir, entry.name)] : []
  )
}

/** Every msg!(...) call: its key and how many arguments follow it. */
function messageCalls(source: string): { key: string; arity: number }[] {
  const calls: { key: string; arity: number }[] = []
  for (let start = source.indexOf('msg!('); start !== -1; start = source.indexOf('msg!(', start + 1)) {
    let depth = 0
    let commas = 0
    let inString = false
    let end = start + 4
    for (; end < source.length; end++) {
      const char = source[end]
      if (inString) {
        if (char === '\\') end++
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') inString = true
      else if ('([{'.includes(char)) depth++
      else if (')]}'.includes(char)) {
        depth--
        if (depth === 0) break
      } else if (char === ',' && depth === 1) commas++
    }
    const body = source.slice(start + 5, end)
    const key = /^\s*"([\w.]+)"/.exec(body)?.[1]
    // The macro's own definition in error.rs has no literal key.
    if (!key) continue
    const trailingComma = /,\s*$/.test(body)
    calls.push({ key, arity: commas - (trailingComma ? 1 : 0) })
  }
  return calls
}

describe('messages named by the Rust backend', () => {
  const calls = rustFiles(SRC).flatMap((file) =>
    messageCalls(readFileSync(file, 'utf8')).map((call) => ({ ...call, file: file.slice(SRC.length + 1) }))
  )

  it('finds the calls', () => {
    expect(calls.length).toBeGreaterThan(0)
  })

  it.each(['pt-BR', 'en', 'es'] as Locale[])('exist in %s with the arguments they are given', (locale) => {
    const main = getMessages(locale).main as unknown as Record<string, unknown>
    const problems: string[] = []
    for (const { key, arity, file } of calls) {
      const entry = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], main)
      if (typeof entry === 'string' && arity === 0) continue
      if (typeof entry === 'function' && entry.length === arity) continue
      problems.push(`${file}: msg!("${key}") with ${arity} argument(s) -> ${typeof entry}${typeof entry === 'function' ? ` of ${entry.length}` : ''}`)
    }
    expect(problems).toEqual([])
  })
})
