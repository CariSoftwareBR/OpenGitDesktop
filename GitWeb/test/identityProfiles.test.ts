import { describe, expect, it } from 'vitest'
import {
  identityProblem,
  isValidEmail,
  type IdentityProfile,
  type RepoIdentity
} from '../src/shared/identity'

describe('shared/identity', () => {

  it('validates e-mails loosely, like git', () => {
    expect(isValidEmail('a@b.co')).toBe(true)
    expect(isValidEmail('1+x@users.noreply.github.com')).toBe(true)
    expect(isValidEmail('no-at-sign')).toBe(false)
    expect(isValidEmail('a b@c.d')).toBe(false)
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
