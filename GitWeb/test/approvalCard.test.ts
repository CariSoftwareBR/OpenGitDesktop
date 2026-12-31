import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'

vi.stubGlobal('window', { api: {}, assistantApi: {}, matchMedia: () => ({ matches: false }) })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
const { ToolCallCard } = await import('../src/renderer/src/views/AiChatView')

function cardText(value: string): string {
  const uiCall = { call: { id: 'c', name: 'comment_pull_request', arguments: {} }, preview: { headline: 'h', fields: [{ label: 'l', value }], severity: 'write' }, status: 'pending' }
  return renderToStaticMarkup(createElement(ToolCallCard, { messageId: 'm', uiCall: uiCall as never })).replace(/<[^>]*>/g, '')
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

it('shows commands without the fence around them', () => {
  expect(cardText('```sh\ngit push\ngit pull\n```')).toMatch(/git push\ngit pull/)
  expect(cardText('```sh\ngit push\n```')).not.toContain('```')
})
