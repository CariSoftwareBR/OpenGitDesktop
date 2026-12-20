import { describe, expect, it } from 'vitest'
import { isSameOrigin } from '../src/shared/sameOrigin'

describe('isSameOrigin', () => {
  it('needs the same scheme, host and port', () => {
    const base = 'https://api.github.com/user/repos'
    expect(isSameOrigin('https://api.github.com/user/repos?page=2', base)).toBe(true)
    expect(isSameOrigin('/repositories/1', base)).toBe(true)
    expect(isSameOrigin('https://evil.com/user/repos?page=2', base)).toBe(false)
    expect(isSameOrigin('http://api.github.com/user/repos', base)).toBe(false)
    expect(isSameOrigin('https://api.github.com:444/x', base)).toBe(false)
    expect(isSameOrigin('https://api.github.com@evil.com/x', base)).toBe(false)
    expect(isSameOrigin('//evil.com/x', base)).toBe(false)
    expect(isSameOrigin('http://[', base)).toBe(false)
  })
})
