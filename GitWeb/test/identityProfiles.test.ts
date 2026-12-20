import { describe, expect, it } from 'vitest'
import {
  gitdirPattern,
  githubNoreplyEmail,
  identityProblem,
  includeIfKey,
  isValidEmail,
  sanitizeProfiles,
  type IdentityProfile,
  type RepoIdentity
} from '../src/shared/identity'

describe('shared/identity', () => {
  it('builds the GitHub no-reply address', () => {
    expect(githubNoreplyEmail(42, 'octocat')).toBe('42+octocat@users.noreply.github.com')
  })

  it('writes the includeIf condition git expects', () => {
    expect(gitdirPattern('C:\\Github\\Acme\\')).toBe('C:/Github/Acme/')
    expect(includeIfKey('C:\\Github\\Acme', 'win32')).toBe('includeIf.gitdir/i:C:/Github/Acme/.path')
    expect(includeIfKey('/home/me/acme', 'linux')).toBe('includeIf.gitdir:/home/me/acme/.path')
  })

  it('validates e-mails loosely, like git', () => {
    expect(isValidEmail('a@b.co')).toBe(true)
    expect(isValidEmail('1+x@users.noreply.github.com')).toBe(true)
    expect(isValidEmail('no-at-sign')).toBe(false)
    expect(isValidEmail('a b@c.d')).toBe(false)
  })

  it('drops malformed and duplicated profiles', () => {
    const profiles = sanitizeProfiles([
      { id: 'a', account: 'acme', folder: null, name: 'Ana', email: 'ana@acme.com' },
      { id: 'a', account: 'dup', folder: null, name: 'Dup', email: 'dup@acme.com' },
      { id: 'b', name: 'Sem email', email: 'nope' },
      { id: 'c', name: '<bad>', email: 'c@c.com' },
      'garbage'
    ])
    expect(profiles.map((p) => p.id)).toEqual(['a'])
  })

  describe('identityProblem', () => {
    const profile: IdentityProfile = { id: 'p', account: 'Acme', folder: null, name: 'Ana', email: 'ana@acme.com' }
    const repo = (patch: Partial<RepoIdentity>): RepoIdentity => ({
      name: 'Ana',
      email: 'ana@acme.com',
      source: 'global',
      profileId: null,
      remoteOwner: 'acme',
      ...patch
    })

    it('says nothing when the e-mail matches the account profile (case-insensitive)', () => {
      expect(identityProblem(repo({ email: 'ANA@acme.com' }), [profile])).toBeNull()
    })

    it('flags a repository of the account committing with another e-mail', () => {
      expect(identityProblem(repo({ email: 'ana@personal.dev' }), [profile])).toEqual({ kind: 'mismatch', profile })
    })

    it('does not guess when no profile names the owner', () => {
      expect(identityProblem(repo({ email: 'x@y.z', remoteOwner: 'someone-else' }), [profile])).toBeNull()
    })

    it('flags a missing identity', () => {
      expect(identityProblem(repo({ email: null }), [])).toEqual({ kind: 'missing' })
    })
  })
})
