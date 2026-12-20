import { describe, expect, it } from 'vitest'
import { sanitizeRepositoryName } from '../src/shared/github'

describe('sanitizeRepositoryName', () => {
  it('keeps what GitHub accepts and turns spaces into dashes', () => {
    expect(sanitizeRepositoryName('  Meu Projeto  ')).toBe('Meu-Projeto')
    expect(sanitizeRepositoryName('loja.v2_final')).toBe('loja.v2_final')
    expect(sanitizeRepositoryName('ação/teste!')).toBe('aoteste')
  })
})
