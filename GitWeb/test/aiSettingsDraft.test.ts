import { describe, expect, it } from 'vitest'
import { followSaved } from '../src/shared/ai'

describe('followSaved', () => {
  const before = { effort: 'off', maxDiffChars: 100, providers: { claude: { model: 'a', apiBaseUrl: '' }, openai: { model: 'x', apiBaseUrl: '' } } }

  it('keeps what was edited and takes what was saved elsewhere', () => {
    const draft = { ...before, maxDiffChars: 200, providers: { ...before.providers, openai: { model: 'mine', apiBaseUrl: '' } } }
    const saved = { ...before, providers: { ...before.providers, claude: { model: 'b', apiBaseUrl: '' } } }
    expect(followSaved(draft, before, saved)).toEqual({
      effort: 'off',
      maxDiffChars: 200,
      providers: { claude: { model: 'b', apiBaseUrl: '' }, openai: { model: 'mine', apiBaseUrl: '' } }
    })
  })

  it('is the saved one when nothing was edited', () => {
    const saved = { ...before, effort: 'high' }
    expect(followSaved(before, before, saved)).toBe(saved)
  })
})
