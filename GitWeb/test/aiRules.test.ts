import { describe, expect, it } from 'vitest'
import { DEFAULT_APP_SETTINGS, isProtectedBranch, sanitizeBranchList } from '../src/shared/settings'
import { formatRepoContext } from '../src/shared/aiPrompts'

describe('protected branches', () => {
  it('defaults to none, so nothing changes for existing users', () => {
    expect(DEFAULT_APP_SETTINGS.aiProtectedBranches).toEqual([])
    expect(DEFAULT_APP_SETTINGS.aiConfirmDanger).toBe(false)
  })

  it('matches exact names and trailing-* prefixes', () => {
    const list = ['main', 'release/*']
    expect(isProtectedBranch('main', list)).toBe(true)
    expect(isProtectedBranch('main-old', list)).toBe(false)
    expect(isProtectedBranch('release/1.2', list)).toBe(true)
    expect(isProtectedBranch('releases', list)).toBe(false)
    expect(isProtectedBranch(null, list)).toBe(false)
    expect(isProtectedBranch('anything', ['*'])).toBe(true)
  })

  it('cleans the saved list', () => {
    expect(sanitizeBranchList([' main ', 'main', '', '-x', 'bad name', 'a*b', 'release/*', 42, 'feat~1'])).toEqual(['main', 'release/*'])
    expect(sanitizeBranchList('main')).toEqual([])
  })

  it('tells the model which branches are off limits', () => {
    const context = formatRepoContext('pt-BR', {
      repoPath: 'C:/r',
      branch: 'main',
      upstream: null,
      statusLines: '',
      lastCommits: '',
      protectedBranches: ['main', 'release/*']
    })
    expect(context).toContain('Branches protegidas pelo usuário: main, release/*')
    expect(formatRepoContext('en', { repoPath: 'C:/r', branch: 'x', upstream: null, statusLines: '', lastCommits: '' })).not.toContain(
      'protected'
    )
  })

  it('sends the workflow editor text as it is now, so Gitin never trusts an older version from the chat', () => {
    const base = { repoPath: 'C:/r', branch: 'x', upstream: null, statusLines: '', lastCommits: '' }
    const context = formatRepoContext('pt-BR', { ...base, workflowDraft: { path: '.github/workflows/ci.yml', dirty: true, text: 'name: CI\non: push\n', gitinChanged: false } })
    expect(context).toContain('editor de workflow do GitHub Actions aberto (aba Actions) em .github/workflows/ci.yml, com alterações não salvas')
    expect(context).toContain('nunca o que você lembra da conversa')
    expect(context).toContain('Nenhuma alteração sua está no editor agora')
    expect(context).toContain('```yaml\nname: CI\non: push\n```')
    const big = formatRepoContext('pt-BR', { ...base, workflowDraft: { path: '', dirty: true, text: 'x'.repeat(20_000), gitinChanged: true } })
    expect(big).toContain('que você lê com read_workflow_draft')
    expect(big).not.toContain('xxxxxxxxxx')
    expect(big).toContain('A sua última alteração está no editor agora')
    expect(formatRepoContext('pt-BR', base)).not.toContain('editor de workflow')
    expect(formatRepoContext('pt-BR', base)).not.toContain('check_action_versions')
    expect(formatRepoContext('pt-BR', { ...base, onActionsTab: true })).toContain('Nunca diga que uma versão não existe ou está errada só pelo que lembra')
  })
})
