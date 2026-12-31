import { describe, expect, it } from 'vitest'
import { isGitHubLogin, parseForkTarget } from '../src/shared/github'

describe('isGitHubLogin', () => {
  it('takes users, organizations and apps', () => {
    expect(isGitHubLogin('octocat')).toBe(true)
    expect(isGitHubLogin('Cari-Software')).toBe(true)
    expect(isGitHubLogin('dependabot[bot]')).toBe(true)
    expect(isGitHubLogin('octocat_acme')).toBe(true)
  })

  it('refuses what would add a search qualifier or is no login', () => {
    expect(isGitHubLogin('octocat repo:other/x')).toBe(false)
    expect(isGitHubLogin('-octocat')).toBe(false)
    expect(isGitHubLogin('')).toBe(false)
  })
})

describe('parseForkTarget', () => {
  it('reads owner/repo, clone URLs and page URLs', () => {
    const kan = { owner: 'kanbn', name: 'kan' }
    expect(parseForkTarget('kanbn/kan')).toEqual(kan)
    expect(parseForkTarget('  https://github.com/kanbn/kan  ')).toEqual(kan)
    expect(parseForkTarget('https://github.com/kanbn/kan.git')).toEqual(kan)
    expect(parseForkTarget('github.com/kanbn/kan')).toEqual(kan)
    expect(parseForkTarget('https://www.github.com/kanbn/kan/tree/main/apps')).toEqual(kan)
    expect(parseForkTarget('git@github.com:kanbn/kan.git')).toEqual(kan)
    expect(parseForkTarget('ssh://git@github.com/kanbn/kan')).toEqual(kan)
    expect(parseForkTarget('vercel/next.js')).toEqual({ owner: 'vercel', name: 'next.js' })
  })

  it('refuses other hosts and things that are not a repository', () => {
    expect(parseForkTarget('')).toBeNull()
    expect(parseForkTarget('kanbn')).toBeNull()
    expect(parseForkTarget('https://github.com/kanbn')).toBeNull()
    expect(parseForkTarget('https://gitlab.com/kanbn/kan')).toBeNull()
    expect(parseForkTarget('file:///github.com/a/b')).toBeNull()
    expect(parseForkTarget('a b/kan')).toBeNull()
    expect(parseForkTarget('kanbn/..')).toBeNull()
  })
})
