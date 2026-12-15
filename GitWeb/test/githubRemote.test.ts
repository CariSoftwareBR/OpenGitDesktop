import { describe, expect, it } from 'vitest'
import { apiBaseForHost, credentialKey, graphqlUrlForHost, nextPageUrl, parseGitHubRemote } from '../src/shared/githubRemote'

describe('parseGitHubRemote', () => {
  it('parses https and ssh remotes', () => {
    expect(parseGitHubRemote('https://github.com/owner/repo.git')).toEqual({
      host: 'github.com',
      apiBase: 'https://api.github.com',
      owner: 'owner',
      repo: 'repo'
    })
    expect(parseGitHubRemote('git@github.com:owner/repo.git')?.repo).toBe('repo')
  })

  it('does not glue embedded credentials onto the host', () => {
    expect(parseGitHubRemote('https://user:tok@GitHub.com/o/r')?.host).toBe('github.com')
  })

  it('uses /api/v3 for enterprise hosts and a case-insensitive credential key', () => {
    expect(apiBaseForHost('ghe.example.com')).toBe('https://ghe.example.com/api/v3')
    expect(graphqlUrlForHost('github.com')).toBe('https://api.github.com/graphql')
    expect(graphqlUrlForHost('ghe.example.com')).toBe('https://ghe.example.com/api/graphql')
    expect(credentialKey('GitHub.com')).toBe(credentialKey('github.com'))
  })

  it('keeps an enterprise port', () => {
    expect(parseGitHubRemote('https://ghe.example.com:8443/o/r.git')?.apiBase).toBe('https://ghe.example.com:8443/api/v3')
  })

  it('rejects hosts that would send the token to another origin', () => {
    for (const url of [
      'git@github.com@evil.com:o/r',
      'https://evil.com\\.github.com/o/r',
      'https://evil.com?x.github.com/o/r',
      'https://evil.com#.github.com/o/r'
    ]) {
      expect(parseGitHubRemote(url), url).toBeNull()
    }
    for (const host of ['api.github.com@evil.com', 'evil.com/x', 'evil.com\\x', 'evil.com?x', 'evil.com#x', 'a b']) {
      expect(() => apiBaseForHost(host), host).toThrow()
      expect(() => graphqlUrlForHost(host), host).toThrow()
      expect(() => credentialKey(host), host).toThrow()
    }
  })

  it('rejects owner or repo names that leave /repos/{owner}/{repo}', () => {
    for (const url of [
      'https://github.com/../r',
      'https://github.com/o/..',
      'https://github.com/./r',
      'https://github.com/o/r/extra',
      'https://github.com/o/r?x',
      'https://github.com/o/r%2F..',
      'git@github.com:o/a#b.git'
    ]) {
      expect(parseGitHubRemote(url), url).toBeNull()
    }
    expect(parseGitHubRemote('https://github.com/o/.github')?.repo).toBe('.github')
    expect(parseGitHubRemote('git@github.com:my-org/my_repo.v2.git')).toMatchObject({ owner: 'my-org', repo: 'my_repo.v2' })
  })
})

describe('nextPageUrl', () => {
  it('returns the rel="next" link', () => {
    const link =
      '<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=5>; rel="last"'
    expect(nextPageUrl(link)).toBe('https://api.github.com/user/repos?page=2')
  })

  it('returns null on the last page or without a header', () => {
    expect(nextPageUrl('<https://api.github.com/x?page=1>; rel="prev"')).toBeNull()
    expect(nextPageUrl(null)).toBeNull()
  })
})
