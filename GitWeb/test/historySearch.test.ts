import { describe, expect, it } from 'vitest'
import {
  accentInsensitivePattern,
  matchingPaths,
  messageMentions,
  searchTerms,
  segmentWords,
  termMatchesSegment
} from '../src/shared/historySearch'

describe('searchTerms', () => {
  it('splits on commas and lines, lower-cases and drops one-letter and repeated terms', () => {
    expect(searchTerms('AI, assistant\nGitin, a, ai')).toEqual(['ai', 'assistant', 'gitin'])
  })
})

describe('matching names', () => {
  it('reads the words of a file or folder name', () => {
    expect(segmentWords('AiChatView.tsx')).toEqual(['ai', 'chat', 'view'])
    expect(segmentWords('model-picker')).toEqual(['model', 'picker'])
    expect(segmentWords('HTMLParser.ts')).toEqual(['html', 'parser'])
  })

  it('matches a whole word, never the inside of one', () => {
    expect(termMatchesSegment('ai', 'aiStore.ts')).toBe(true)
    expect(termMatchesSegment('ai', 'ai')).toBe(true)
    expect(termMatchesSegment('ai', 'maintain.ts')).toBe(false)
    expect(termMatchesSegment('ai', 'detail.ts')).toBe(false)
  })

  it('lets a longer term match the start of a word', () => {
    expect(termMatchesSegment('assist', 'AssistantEdge.tsx')).toBe(true)
    expect(termMatchesSegment('chat', 'AiChatView.tsx')).toBe(true)
  })

  it('matches a term of several words against consecutive words', () => {
    expect(termMatchesSegment('model picker', 'ModelPicker.tsx')).toBe(true)
    expect(termMatchesSegment('chat view', 'AiChatView.tsx')).toBe(true)
    expect(termMatchesSegment('view chat', 'AiChatView.tsx')).toBe(false)
  })

  it('takes a matching folder for everything under it', () => {
    const files = ['src/lib/ai/tools.ts', 'src/lib/ai/prompts.ts', 'src/store/aiStore.ts', 'src/views/HistoryView.tsx', 'README.md']
    expect(matchingPaths(files, ['ai']).paths).toEqual(['src/lib/ai/', 'src/store/aiStore.ts'])
  })

  it('says when more paths matched than it kept', () => {
    const files = Array.from({ length: 5 }, (_, i) => `ai${i}/x.ts`)
    expect(matchingPaths(files, ['ai0', 'ai1', 'ai2', 'ai3', 'ai4'], 3)).toEqual({ paths: ['ai0/', 'ai1/', 'ai2/'], cut: true })
  })
})

describe('messageMentions', () => {
  it('finds a term only as a word of the message', () => {
    expect(messageMentions('feat: assistente de IA no chat', ['ia'])).toBe(true)
    expect(messageMentions('fix: mais validações nas corridas', ['ai'])).toBe(false)
    expect(messageMentions("Gitin's new face", ['gitin'])).toBe(true)
    expect(messageMentions('refactor AiChatView', ['ai'])).toBe(true)
  })

  it('finds a term with or without accents', () => {
    expect(messageMentions('fix: histórico do Gitin', ['historico'])).toBe(true)
    expect(messageMentions('fix: historico do Gitin', ['histórico'])).toBe(true)
    expect(termMatchesSegment('historico', 'HistóricoView.tsx')).toBe(true)
    expect(termMatchesSegment('configuração', 'configuracao')).toBe(true)
  })

  it('needs the words of a longer term in a row', () => {
    expect(messageMentions('add the model picker to the chat', ['model picker'])).toBe(true)
    expect(messageMentions('picker for the model', ['model picker'])).toBe(false)
  })
})

describe('accentInsensitivePattern', () => {
  it('lets each vowel and ç come with or without an accent, and escapes the rest', () => {
    expect(new RegExp(accentInsensitivePattern('histórico')).test('o histórico')).toBe(true)
    expect(new RegExp(accentInsensitivePattern('historico')).test('o HISTÓRICO'.toLowerCase())).toBe(true)
    expect(new RegExp(accentInsensitivePattern('ação')).test('acao')).toBe(true)
    expect(new RegExp(accentInsensitivePattern('a.b')).test('axb')).toBe(false)
  })
})
