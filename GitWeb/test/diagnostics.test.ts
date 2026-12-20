import { describe, expect, it } from 'vitest'
import { isGitVersionAtLeast, isSshRemote, parseGitVersion, sortChecks, type DiagnosticCheck } from '../src/shared/diagnostics'

describe('shared/diagnostics', () => {
  it('reads git versions, Windows builds included', () => {
    expect(parseGitVersion('git version 2.56.1.windows.1')).toEqual([2, 56, 1])
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')).toEqual([2, 39, 5])
    expect(parseGitVersion('git version 2.40')).toEqual([2, 40, 0])
    expect(parseGitVersion('nope')).toBeNull()
    expect(isGitVersionAtLeast([2, 36, 0], [2, 36])).toBe(true)
    expect(isGitVersionAtLeast([2, 35, 9], [2, 36])).toBe(false)
    expect(isGitVersionAtLeast([3, 0, 0], [2, 36])).toBe(true)
  })

  it('tells SSH remotes from the others', () => {
    expect(isSshRemote('git@github.com:acme/site.git')).toBe(true)
    expect(isSshRemote('ssh://git@host:2222/acme/site.git')).toBe(true)
    expect(isSshRemote('https://github.com/acme/site.git')).toBe(false)
    expect(isSshRemote('https://user@github.com/acme/site.git')).toBe(false)
    expect(isSshRemote('C:\\repos\\site')).toBe(false)
    expect(isSshRemote(null)).toBe(false)
  })

  it('puts problems first', () => {
    const make = (id: DiagnosticCheck['id'], status: DiagnosticCheck['status']): DiagnosticCheck => ({ id, status, reason: 'ok', value: null, fix: null })
    const sorted = sortChecks([make('git', 'ok'), make('github', 'error'), make('lfs', 'info'), make('identity', 'warn')])
    expect(sorted.map((c) => c.id)).toEqual(['github', 'identity', 'lfs', 'git'])
  })
})
