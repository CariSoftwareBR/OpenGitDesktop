import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import {
  accentInsensitivePattern,
  matchingPaths,
  messageMentions,
  searchTerms,
  segmentWords,
  termMatchesSegment
} from '../src/shared/historySearch'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const { searchHistory } = await import('../src/main/gitProcess')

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

describe('searchHistory in a real repository', () => {
  it('finds commits by message and by the paths a term names, newest first', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-history-'))
    try {
      const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
      const commitAt = (message: string, date: string): void => {
        execFileSync('git', ['commit', '-q', '-m', message], {
          cwd: repo,
          env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
        })
      }
      git('init', '-q')
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.com')
      mkdirSync(join(repo, 'src', 'ai'), { recursive: true })
      writeFileSync(join(repo, 'README.md'), 'x\n')
      git('add', '.')
      commitAt('Start', '2026-01-01T10:00:00Z')
      writeFileSync(join(repo, 'src', 'ai', 'chat.ts'), 'chat\n')
      writeFileSync(join(repo, 'src', 'ai', 'histórico.ts'), 'h\n')
      git('add', '.')
      commitAt('Add the chat', '2026-01-02T10:00:00Z')
      writeFileSync(join(repo, 'README.md'), 'y\n')
      git('add', '.')
      commitAt('Explain the Gitin assistant', '2026-01-03T10:00:00Z')
      writeFileSync(join(repo, 'src', 'maintain.ts'), 'm\n')
      git('add', '.')
      commitAt('Unrelated work, mais nada', '2026-01-04T10:00:00Z')

      const found = await searchHistory(repo, 'ai, gitin')

      expect(found.paths).toEqual(['src/ai/'])
      expect(found.hits.map((h) => h.commit.summary)).toEqual(['Explain the Gitin assistant', 'Add the chat'])
      expect(found.hits[0]).toMatchObject({ byMessage: true, files: [] })
      expect(found.hits[1]).toMatchObject({ byMessage: false, files: ['src/ai/chat.ts', 'src/ai/histórico.ts'] })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('orders by the moment, whatever the author\'s time zone', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-history-tz-'))
    try {
      const run = (args: string[], date?: string): void => {
        execFileSync('git', args, { cwd: repo, env: date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env })
      }
      run(['init', '-q'])
      run(['config', 'user.name', 'Test'])
      run(['config', 'user.email', 'test@example.com'])
      // 22:00 at -03:00 is 01:00 UTC of the 6th: later than 00:30 UTC, though it reads earlier as text.
      run(['commit', '-q', '--allow-empty', '-m', 'ai later'], '2026-01-05T22:00:00-03:00')
      run(['commit', '-q', '--allow-empty', '-m', 'ai earlier'], '2026-01-06T00:30:00+00:00')

      expect((await searchHistory(repo, 'ai')).hits.map((h) => h.commit.summary)).toEqual(['ai later', 'ai earlier'])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('looks past a window full of the term inside other words', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-history-window-'))
    try {
      const git = (...args: string[]): void => void execFileSync('git', args, { cwd: repo })
      git('init', '-q')
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.com')
      git('commit', '-q', '--allow-empty', '-m', 'feat: o chat da ai')
      // Newer, and each has "ai" only inside "mais": with limit 1 the first window holds 10.
      for (let i = 0; i < 12; i++) git('commit', '-q', '--allow-empty', '-m', `fix: mais um ajuste ${i}`)

      expect((await searchHistory(repo, 'ai', 1)).hits.map((h) => h.commit.summary)).toEqual(['feat: o chat da ai'])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('finds an accented message from a term without accents', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-history-accent-'))
    try {
      const git = (...args: string[]): void => void execFileSync('git', args, { cwd: repo })
      git('init', '-q')
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.com')
      git('commit', '-q', '--allow-empty', '-m', 'feat: busca no histórico')

      expect((await searchHistory(repo, 'historico')).hits.map((h) => h.commit.summary)).toEqual(['feat: busca no histórico'])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('answers an empty repository with no hits', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-history-empty-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      expect((await searchHistory(repo, 'ai')).hits).toEqual([])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
