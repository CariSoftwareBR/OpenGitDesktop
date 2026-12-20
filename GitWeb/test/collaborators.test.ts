import { describe, expect, it } from 'vitest'
import { canManageCollaborator, normalizeGitHubUsername, userSearchQuery } from '../src/shared/github'

describe('userSearchQuery', () => {
  it('finds the login in a pasted mention or profile URL', () => {
    expect(userSearchQuery(' @octocat ')).toBe('octocat')
    expect(userSearchQuery('https://github.com/octocat')).toBe('octocat')
  })

  it('keeps a full name as typed', () => {
    expect(userSearchQuery(' Ana Souza ')).toBe('Ana Souza')
  })
})

describe('normalizeGitHubUsername', () => {
  it.each([
    ['octocat', 'octocat'],
    ['  octocat  ', 'octocat'],
    ['@octocat', 'octocat'],
    ['https://github.com/octocat', 'octocat'],
    ['https://github.com/octocat/', 'octocat'],
    ['https://github.com/octocat?tab=repositories', 'octocat'],
    ['https://github.com/octocat#readme', 'octocat'],
    ['github.com/octocat', 'octocat'],
    ['www.github.com/octocat/', 'octocat'],
    ['https://github.example.com:8443/octocat', 'octocat'],
    ['octo-cat', 'octo-cat'],
    ['octo_corp', 'octo_corp'],
    ['a', 'a']
  ])('reads %j as %j', (input, expected) => {
    expect(normalizeGitHubUsername(input)).toBe(expected)
  })

  it.each(['', '   ', 'someone@example.com', '-octocat', 'octocat-', 'two words', 'octocat/repo', 'github.com/octocat/repo', 'github.com', 'a'.repeat(40)])(
    'rejects %j',
    (input) => {
      expect(normalizeGitHubUsername(input)).toBeNull()
    }
  )
})

describe('canManageCollaborator', () => {
  const context = { canAdminister: true, owner: 'Owner', viewer: 'Me' }
  const collaborator = (login: string, direct = true): { login: string; avatarUrl: string; role: string; direct: boolean } => ({
    login,
    avatarUrl: '',
    role: 'write',
    direct
  })

  it('allows a direct collaborator for an admin', () => {
    expect(canManageCollaborator(collaborator('someone'), context)).toBe(true)
  })

  it('never offers the owner or the signed-in account, whatever the casing', () => {
    expect(canManageCollaborator(collaborator('owner'), context)).toBe(false)
    expect(canManageCollaborator(collaborator('ME'), context)).toBe(false)
  })

  it('leaves inherited access alone', () => {
    expect(canManageCollaborator(collaborator('via-team', false), context)).toBe(false)
  })

  it('offers nothing to someone who is not an admin', () => {
    expect(canManageCollaborator(collaborator('someone'), { ...context, canAdminister: false })).toBe(false)
  })
})
