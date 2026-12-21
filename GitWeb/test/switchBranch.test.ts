import { describe, expect, it } from 'vitest'
import { stashBranchName } from '../src/shared/git'

describe('stashBranchName', () => {
  it('reads the branch from both stash subject forms', () => {
    expect(stashBranchName('On treinamento-ptbr: Alterações deixadas em treinamento-ptbr')).toBe('treinamento-ptbr')
    expect(stashBranchName('WIP on feature/x: 1a2b3c4 Ajusta filtro')).toBe('feature/x')
  })

  it('returns null for an unexpected subject', () => {
    expect(stashBranchName('something else')).toBeNull()
  })
})
