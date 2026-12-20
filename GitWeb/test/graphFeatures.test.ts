import { describe, expect, it } from 'vitest'
import { parseRebasePlan, validateRebasePlan } from '../src/shared/gitParsing'

describe('rebase plans', () => {
  const local = ['aaaa1111'.padEnd(40, '0'), 'bbbb2222'.padEnd(40, '0'), 'cccc3333'.padEnd(40, '0')]

  it('parses actions, aliases and reword messages', () => {
    expect(parseRebasePlan('# comment\npick aaaa111\ns bbbb222\nreword cccc333 Novo título\n')).toEqual([
      { hash: 'aaaa111', action: 'pick' },
      { hash: 'bbbb222', action: 'squash' },
      { hash: 'cccc333', action: 'reword', message: 'Novo título' }
    ])
    expect(() => parseRebasePlan('explode aaaa111')).toThrow()
  })

  it('accepts full SHA-256 hashes', () => {
    const hash = 'ab'.repeat(32)
    expect(parseRebasePlan(`pick ${hash}`)).toEqual([{ hash, action: 'pick' }])
  })

  it('expands short hashes and requires every local commit once', () => {
    const ok = validateRebasePlan(parseRebasePlan('pick aaaa\nfixup cccc\ndrop bbbb'), local)
    expect(ok.ok && ok.steps.map((s) => s.hash)).toEqual([local[0], local[2], local[1]])
    expect(validateRebasePlan(parseRebasePlan('pick aaaa\npick bbbb'), local)).toMatchObject({ ok: false, problem: { kind: 'missing' } })
    expect(validateRebasePlan(parseRebasePlan('pick aaaa\npick aaaa\npick bbbb\npick cccc'), local)).toMatchObject({
      ok: false,
      problem: { kind: 'duplicate' }
    })
    expect(validateRebasePlan(parseRebasePlan('squash aaaa\npick bbbb\npick cccc'), local)).toMatchObject({
      ok: false,
      problem: { kind: 'squashFirst' }
    })
    expect(validateRebasePlan(parseRebasePlan('drop aaaa\ndrop bbbb\ndrop cccc'), local)).toMatchObject({
      ok: false,
      problem: { kind: 'nothingKept' }
    })
  })
})
