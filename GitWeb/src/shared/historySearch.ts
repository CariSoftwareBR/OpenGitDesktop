import type { CommitSummary } from './git'

// The matching half of search_history, kept pure so it can be tested: which
// terms the model sent, and which folders and files of the repository they name.

/** One commit search_history found, and why. */
export interface HistorySearchHit {
  commit: CommitSummary
  /** The commit message mentions a term. */
  byMessage: boolean
  /** Files the commit changed under the paths the terms named. */
  files: string[]
}

export interface HistorySearchResult {
  terms: string[]
  /** Folders (ending in "/") and files whose names match a term: the paths searched. */
  paths: string[]
  /** More paths matched than were searched. */
  pathsCut: boolean
  hits: HistorySearchHit[]
}

const MAX_TERMS = 10
/** Below this, a term only matches a whole word: "ai" must not match "maintain". */
const PREFIX_FROM = 4
export const MAX_SEARCH_PATHS = 80

/** "ai, assistant\ngitin" → ['ai', 'assistant', 'gitin']: lower case, no repeats, at least 2 characters. */
export function searchTerms(text: string): string[] {
  const terms = text
    .split(/[,;\n]+/)
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 2)
  return [...new Set(terms)].slice(0, MAX_TERMS)
}

/** The text without accents, case kept: "Histórico" → "Historico". A term typed either way finds the other. */
export function foldAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '')
}

const ACCENTED: Record<string, string> = { a: 'áàâãäå', e: 'éèêë', i: 'íìîï', o: 'óòôõö', u: 'úùûü', c: 'ç', n: 'ñ' }

/**
 * An extended regular expression for git's --grep that finds the term with or
 * without accents: "histórico" → "hist(o|ó|ò|…)rico". Alternation, not a
 * bracket: git's regex reads bytes, and an accented letter is two.
 */
export function accentInsensitivePattern(term: string): string {
  return [...foldAccents(term)]
    .map((char) => {
      const variants = ACCENTED[char.toLowerCase()]
      if (!variants) return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return `(${[char.toLowerCase(), ...variants, ...variants.toUpperCase()].join('|')})`
    })
    .join('')
}

/** Words of any text, camelCase and snake_case split, accents off: "Gitin's AiChatView" → ['gitin', 's', 'ai', 'chat', 'view']. */
export function textWords(text: string): string[] {
  return foldAccents(text)
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.toLowerCase())
    .filter(Boolean)
}

/** The words of one path segment, extension left out: "AiChatView.tsx" → ['ai', 'chat', 'view']. */
export function segmentWords(segment: string): string[] {
  return textWords(segment.replace(/\.[^.]+$/, ''))
}

/**
 * A term is in a list of words when it is one of them, or starts one if it is
 * long enough; a term of several words must find them in a row.
 */
function wordsMention(words: string[], term: string): boolean {
  const wanted = textWords(term)
  if (wanted.length === 0) return false
  const fits = (word: string | undefined, part: string): boolean =>
    word !== undefined && (word === part || (part.length >= PREFIX_FROM && word.startsWith(part)))
  return words.some((_, start) => wanted.every((part, i) => fits(words[start + i], part)))
}

/** The commit message names a term as a word, not inside another one ("ai" is not in "mais"). */
export function messageMentions(message: string, terms: string[]): boolean {
  const words = textWords(message)
  return terms.some((term) => wordsMention(words, term))
}

function compact(text: string): string {
  return foldAccents(text).toLowerCase().replace(/[\s._-]+/g, '')
}

/** A term names a segment when its words are there in a row ("model picker" in ModelPicker), or it is the whole name. */
export function termMatchesSegment(term: string, segment: string): boolean {
  return compact(term) === compact(segment.replace(/\.[^.]+$/, '')) || wordsMention(segmentWords(segment), term)
}

/**
 * The paths to search for a set of terms: a matching folder stands for
 * everything under it, a matching file for itself, and nothing is listed twice
 * under a folder already taken. Shallowest first, at most `max`.
 */
export function matchingPaths(files: string[], terms: string[], max = MAX_SEARCH_PATHS): { paths: string[]; cut: boolean } {
  const found = new Set<string>()
  // A big repository repeats the same folder names in thousands of paths: each name is judged once.
  const judged = new Map<string, boolean>()
  const matches = (segment: string): boolean => {
    let match = judged.get(segment)
    if (match === undefined) {
      match = terms.some((term) => termMatchesSegment(term, segment))
      judged.set(segment, match)
    }
    return match
  }
  for (const file of files) {
    const segments = file.split('/')
    for (let i = 0; i < segments.length; i++) {
      if (!matches(segments[i])) continue
      const isFolder = i < segments.length - 1
      found.add(isFolder ? `${segments.slice(0, i + 1).join('/')}/` : file)
      break
    }
  }
  const depth = (path: string): number => path.replace(/\/$/, '').split('/').length
  const sorted = [...found].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
  const kept: string[] = []
  for (const path of sorted) {
    if (!kept.some((folder) => folder.endsWith('/') && path.startsWith(folder))) kept.push(path)
    // One past the limit is enough to know it was cut.
    if (kept.length > max) break
  }
  return { paths: kept.slice(0, max), cut: kept.length > max }
}
