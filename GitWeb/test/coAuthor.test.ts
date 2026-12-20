import { describe, expect, it } from 'vitest'
import { PROJECT_CO_AUTHOR_TRAILER, withProjectCoAuthor } from '../src/shared/settings'

describe('withProjectCoAuthor', () => {
  it('becomes the whole description when there is none', () => {
    expect(withProjectCoAuthor('')).toBe(PROJECT_CO_AUTHOR_TRAILER)
    expect(withProjectCoAuthor('  \n')).toBe(PROJECT_CO_AUTHOR_TRAILER)
  })

  it('goes after a blank line, so git reads it as a trailer', () => {
    expect(withProjectCoAuthor('Explains the change.\n')).toBe(`Explains the change.\n\n${PROJECT_CO_AUTHOR_TRAILER}`)
  })

  it('joins an existing trailer block instead of starting a new paragraph', () => {
    const description = 'Body.\n\nCo-authored-by: Someone <someone@example.com>'
    expect(withProjectCoAuthor(description)).toBe(`${description}\n${PROJECT_CO_AUTHOR_TRAILER}`)
  })

  it('is never added twice', () => {
    const once = withProjectCoAuthor('Body.')
    expect(withProjectCoAuthor(once)).toBe(once)
    expect(withProjectCoAuthor(once.toUpperCase())).toBe(once.toUpperCase())
  })

  it('credits only the project, never a personal account', () => {
    expect(PROJECT_CO_AUTHOR_TRAILER).toMatch(/^Co-authored-by: OpenGitDesktop </)
    expect(PROJECT_CO_AUTHOR_TRAILER).not.toMatch(/paulocarinhena/i)
  })
})
