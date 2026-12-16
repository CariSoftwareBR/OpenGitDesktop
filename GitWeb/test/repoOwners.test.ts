import { beforeEach, describe, expect, it, vi } from 'vitest'
import { groupByOwner, loadRepoGrouping, remoteOwner, saveRepoGrouping } from '../src/renderer/src/lib/repoOwners'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
beforeEach(() => store.clear())

describe('initial screen grouped by owner', () => {
  it('reads the owner from the origin URL', () => {
    expect(remoteOwner('https://github.com/CariSoftwareBR/OpenGitDesktop.git')).toBe('CariSoftwareBR')
    expect(remoteOwner('git@github.com:paulocarinhena/Dublagem.git\n')).toBe('paulocarinhena')
    expect(remoteOwner('https://gitlab.com/acme/site')).toBe('gitlab.com/acme')
    expect(remoteOwner(null)).toBeNull()
    expect(remoteOwner('C:/repos/bare.git')).toBeNull()
  })

  it('groups by owner, alphabetical and without case, the ones without GitHub last', () => {
    const repos = [{ path: 'a' }, { path: 'b' }, { path: 'c' }, { path: 'd' }, { path: 'e' }]
    const owners = { a: 'zeta', b: null, c: 'Acme', d: 'acme' }
    expect(groupByOwner(repos, owners).map((g) => [g.owner, g.repos.map((r) => r.path)])).toEqual([
      ['Acme', ['c', 'd']],
      ['zeta', ['a']],
      [null, ['b', 'e']]
    ])
  })

  it('remembers the chosen grouping, manual by default', () => {
    expect(loadRepoGrouping()).toBe('manual')
    saveRepoGrouping('auto')
    expect(loadRepoGrouping()).toBe('auto')
  })
})
