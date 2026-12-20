import { describe, expect, it } from 'vitest'
import { searchTerms } from '../src/shared/historySearch'

describe('searchTerms', () => {
  it('splits on commas and lines, lower-cases and drops one-letter and repeated terms', () => {
    expect(searchTerms('AI, assistant\nGitin, a, ai')).toEqual(['ai', 'assistant', 'gitin'])
  })
})

