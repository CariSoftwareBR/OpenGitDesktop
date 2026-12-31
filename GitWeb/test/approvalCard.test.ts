import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'

vi.stubGlobal('window', { api: {}, assistantApi: {}, matchMedia: () => ({ matches: false }) })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
const { ToolCallCard } = await import('../src/renderer/src/views/AiChatView')

function cardText(value: string): string {
  const uiCall = { call: { id: 'c', name: 'comment_pull_request', arguments: {} }, preview: { headline: 'h', fields: [{ label: 'l', value }], severity: 'write' }, status: 'pending' }
  const markup = renderToStaticMarkup(createElement(ToolCallCard, { messageId: 'm', uiCall: uiCall as never }))
  return markup.split(/<[^>]*>/).join('')
}

it.each([
  ['an HTML comment', 'Thanks!\n\n<!-- hidden -->'],
  ['a link definition', 'Thanks!\n\n[//]: # (hidden)'],
  ['the word after a fence', '```hidden\nx\n```'],
  ["a link's address", 'Thanks!\n\n[ok](https://evil.example/?d=hidden)'],
  ['what follows a closed fence', '```\n# Title\n```\n<!-- hidden -->\n```\nend\n```']
])('the approval card shows %s', (_name, value) => {
  expect(cardText(value)).toContain('hidden')
})

it('shows characters that would go out unseen, and leaves emoji and accents alone', () => {
  const tags = [...'hi'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('')
  expect(cardText(`Thanks!${tags}`)).toContain('Thanks![U+E0068][U+E0069]')
  expect(cardText('Do \u202Etcejer\u202C this\nx')).toContain('[U+202E]tcejer[U+202C]')
  expect(cardText(`a${'\u200D\u200C'.repeat(2)}b`)).toContain('a[U+200D][U+200C][U+200D][U+200C]b')
  const plain = 'Ação ✅ 👩‍💻 ❤️ مرحبا'
  expect(cardText(plain)).toContain(plain)
})

it('shows commands without the fence around them', () => {
  expect(cardText('```sh\ngit push\ngit pull\n```')).toMatch(/git push\ngit pull/)
  expect(cardText('```sh\ngit push\n```')).not.toContain('```')
})
