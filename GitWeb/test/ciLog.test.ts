import { describe, expect, it } from 'vitest'
import { ciLogExcerpt, ciLogText } from '../src/shared/ciLog'

const stamp = (line: string): string => `2026-12-16T13:00:00.1234567Z ${line}`

describe('ciLogExcerpt', () => {
  it('keeps the lines before the real error, without timestamps, colors or group markers', () => {
    const log = [
      ...Array.from({ length: 300 }, (_, i) => stamp(`setup line ${i}`)),
      stamp('##[group]Run npm test'),
      stamp('\x1b[31mFAIL\x1b[0m test/x.test.ts > adds'),
      stamp('##[endgroup]'),
      stamp('##[error]AssertionError: expected 2 to be 3'),
      stamp('##[error]Process completed with exit code 1.'),
      stamp('Post job cleanup.')
    ].join('\n')
    const excerpt = ciLogExcerpt(log)
    expect(excerpt.startsWith('…\n')).toBe(true)
    expect(excerpt).toContain('▸ Run npm test\nFAIL test/x.test.ts > adds\n##[error]AssertionError')
    expect(excerpt.endsWith('##[error]Process completed with exit code 1.')).toBe(true)
    expect(excerpt).not.toContain('2026-12-16T')
    expect(excerpt).not.toContain('setup line 100')
    expect(excerpt).not.toContain('Post job cleanup')
  })

  it('keeps what follows a last real error when the runner never wrote its exit line', () => {
    const log = [stamp('##[error]Unhandled exception'), stamp('   at Main()'), stamp('   at Run()'), ...Array.from({ length: 60 }, (_, i) => stamp(`tail ${i}`))].join('\n')
    const excerpt = ciLogExcerpt(log)
    expect(excerpt).toContain('##[error]Unhandled exception\n   at Main()\n   at Run()')
    expect(excerpt).toContain('tail 37')
    expect(excerpt).not.toContain('tail 38')
    expect(excerpt.endsWith('\n…')).toBe(true)
  })

  it('keeps the error line when what follows it is longer than the budget', () => {
    const log = [
      ...Array.from({ length: 20 }, (_, i) => stamp(`build ${i}`)),
      stamp('##[error]Snapshot mismatch in test/view.test.ts'),
      ...Array.from({ length: 40 }, (_, i) => stamp(`- dump ${i} ${'y'.repeat(200)}`)),
      stamp('##[error]Process completed with exit code 1.')
    ].join('\n')
    const excerpt = ciLogExcerpt(log)
    expect(excerpt.startsWith('…\n##[error]Snapshot mismatch')).toBe(true)
    expect(excerpt.endsWith('\n…')).toBe(true)
    expect(excerpt.length).toBeLessThanOrEqual(6000 + 4)
  })

  it('takes the end of a log with no error marker, and the end when it is too long', () => {
    expect(ciLogExcerpt([stamp('a'), stamp('b'), ''].join('\n'))).toBe('a\nb')
    const long = ciLogExcerpt(Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n'), 100)
    expect(long.startsWith('…\n')).toBe(true)
    expect(long.endsWith(`line 49 ${'x'.repeat(40)}`)).toBe(true)
    expect(long.length).toBeLessThanOrEqual(102)
  })
})

describe('ciLogText', () => {
  it('cleans the whole log for reading and keeps whole lines from the end when it is too long', () => {
    expect(ciLogText([stamp('##[group]Run npm ci'), stamp('added 10 packages'), stamp('##[endgroup]'), ''].join('\n'))).toBe('▸ Run npm ci\nadded 10 packages')
    const long = ciLogText(Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'), 30)
    expect(long.startsWith('…\n')).toBe(true)
    expect(long.endsWith('line 19')).toBe(true)
    expect(long.split('\n').slice(1).every((line) => /^line \d+$/.test(line))).toBe(true)
  })
})
