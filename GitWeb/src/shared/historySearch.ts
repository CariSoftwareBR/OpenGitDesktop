// The IPC types come from the Rust backend: `cargo test` writes them.
export type { HistorySearchHit } from './generated/HistorySearchHit'
export type { HistorySearchResult } from './generated/HistorySearchResult'

// search_history runs in the backend (src-tauri/src/git/history.rs); the UI
// splits the terms the model sent and shows what came back.

const MAX_TERMS = 10

/** "ai, assistant\ngitin" → ['ai', 'assistant', 'gitin']: lower case, no repeats, at least 2 characters. */
export function searchTerms(text: string): string[] {
  const terms = text
    .split(/[,;\n]+/)
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 2)
  return [...new Set(terms)].slice(0, MAX_TERMS)
}
