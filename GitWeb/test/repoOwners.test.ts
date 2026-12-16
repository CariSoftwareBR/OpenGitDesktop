import { beforeEach, describe, expect, it, vi } from 'vitest'
import { groupByOwner, isGitHubOwner, loadCollapsedOwners, loadRepoGrouping, remoteOwner, saveCollapsedOwners, saveRepoGrouping } from '../src/renderer/src/lib/repoOwners'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
beforeEach(() => store.clear())

describe('initial screen grouped by owner', () => {
  it('reads the owner from the origin URL', () => {
    expect(remoteOwner('https://github.com/CariSoftwareBR/OpenGitDesktop.git')).toBe('CariSoftwareBR')
    expect(remoteOwner('git@github.com:paulocarinhena/Dublagem.git\n')).toBe('paulocarinhena')
    expect(remoteOwner('https://gitlab.com/acme/site')).toBe('gitlab.com/acme')
    expect(remoteOwner('ssh://git@github.com/acme/site.git')).toBe('acme')
    expect(remoteOwner('alice@github.com:acme/site.git')).toBe('acme')
    expect(remoteOwner('https://gitlab.com/acme/web/site.git')).toBe('gitlab.com/acme/web')
    expect(remoteOwner('https://dev.azure.com/contoso/proj/_git/site')).toBe('dev.azure.com/contoso')
    expect(isGitHubOwner('acme')).toBe(true)
    expect(isGitHubOwner('gitlab.com/acme')).toBe(false)
    expect(remoteOwner(null)).toBeNull()
    expect(remoteOwner('C:/repos/bare.git')).toBeNull()
    // A port, or www., does not make another owner.
    expect(remoteOwner('ssh://git@gitlab.example.com:2222/grupo/repo.git')).toBe(remoteOwner('git@gitlab.example.com:grupo/repo.git'))
    expect(remoteOwner('ssh://git@github.com:22/acme/site.git')).toBe('acme')
    expect(remoteOwner('https://www.github.com/acme/site.git')).toBe('acme')
  })

  it('groups by owner, alphabetical and without case, the ones without a remote last, and waits for unknown ones', () => {
    const repos = [{ path: 'a' }, { path: 'b' }, { path: 'c' }, { path: 'd' }, { path: 'e' }]
    const owners = { a: 'zeta', b: null, c: 'Acme', d: 'acme' }
    expect(groupByOwner(repos, owners).map((g) => [g.owner, g.repos.map((r) => r.path)])).toEqual([
      ['Acme', ['c', 'd']],
      ['zeta', ['a']],
      [null, ['b']]
    ])
  })

  it('remembers the chosen grouping, manual by default', () => {
    expect(loadRepoGrouping()).toBe('manual')
    saveRepoGrouping('auto')
    expect(loadRepoGrouping()).toBe('auto')
  })

  it('remembers the folded owner groups, and ignores a broken saved value', () => {
    expect(loadCollapsedOwners()).toEqual(new Set())
    saveCollapsedOwners(new Set(['acme', '']))
    expect(loadCollapsedOwners()).toEqual(new Set(['acme', '']))
    store.set('initialOwnerCollapsed', '{oops')
    expect(loadCollapsedOwners()).toEqual(new Set())
  })
})
