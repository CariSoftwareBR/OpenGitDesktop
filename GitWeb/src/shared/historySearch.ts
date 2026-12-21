import type { CommitSummary } from './git'

// search_history runs in the backend (src-tauri/src/git/history.rs); the UI
// splits the terms the model sent and shows what came back.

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

/** "ai, assistant\ngitin" → ['ai', 'assistant', 'gitin']: lower case, no repeats, at least 2 characters. */
export function searchTerms(text: string): string[] {
  const terms = text
    .split(/[,;\n]+/)
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 2)
  return [...new Set(terms)].slice(0, MAX_TERMS)
}

