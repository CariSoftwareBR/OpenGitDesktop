import { describe, expect, it, vi } from 'vitest'
import type { ChatUiMessage, ToolCallStatus } from '../src/renderer/src/store/aiStore'

vi.stubGlobal('window', { api: {} })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })

const { gitinReaction } = await import('../src/renderer/src/lib/gitinReactions')

const user = (id: string, content: string): ChatUiMessage => ({ id, role: 'user', content })
const withTool = (name: string, status: ToolCallStatus): ChatUiMessage => ({
  id: 'a1',
  role: 'assistant',
  content: '',
  toolCalls: [
    {
      call: { id: 'c1', name, arguments: {} },
      preview: { headline: name, fields: [] },
      resolvedArgs: {},
      repoPath: null,
      status
    } as unknown as NonNullable<ChatUiMessage['toolCalls']>[number]
  ]
})

describe('gitinReaction', () => {
  it('melts at praise, in any of the languages, accents and emoji included', () => {
    for (const text of ['valeu, mandou bem!', 'Ótimo trabalho', 'thanks a lot', '¡Gracias!', 'perfeito 👍', '❤'])
      expect(gitinReaction([], [user('u1', text)])).toBe('love')
  })

  it('gets shy at a complaint', () => {
    expect(gitinReaction([], [user('u1', 'não funcionou, tá errado')])).toBe('sorry')
    expect(gitinReaction([], [user('u1', "that didn't work")])).toBe('sorry')
  })

  it('matches whole words only, and leaves plain requests alone', () => {
    expect(gitinReaction([], [user('u1', 'faça o commit das mudanças')])).toBeNull()
    expect(gitinReaction([], [user('u1', 'abra o arquivo desktop.ts')])).toBeNull()
  })

  it('reacts only to a new user message, not one already there', () => {
    const history = [user('u1', 'valeu!')]
    expect(gitinReaction(history, [...history])).toBeNull()
  })

  it('is proud when a change works, grumpy when it fails, down when it is turned down', () => {
    const pending = [withTool('commit', 'pending')]
    expect(gitinReaction(pending, [withTool('commit', 'completed')])).toBe('proud')
    expect(gitinReaction(pending, [withTool('commit', 'failed')])).toBe('pout')
    expect(gitinReaction(pending, [withTool('commit', 'cancelled')])).toBe('sad')
  })

  it('ignores read-only tools finishing', () => {
    expect(gitinReaction([withTool('get_status', 'running')], [withTool('get_status', 'completed')])).toBeNull()
  })
})
