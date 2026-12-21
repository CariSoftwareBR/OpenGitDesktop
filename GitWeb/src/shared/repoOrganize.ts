import type { ReorganizePlan } from './generated/ReorganizePlan'
import type { ReorganizeResult } from './generated/ReorganizeResult'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { ReorganizePlan } from './generated/ReorganizePlan'
export type { ReorganizeResult } from './generated/ReorganizeResult'
export type { RepoMove } from './generated/RepoMove'

export type RepoSkipReason = ReorganizePlan['skipped'][number]['reason']

/**
 * `stranded`: couldn't finish or undo the move; `detail` says where the repository is now.
 * `ownerFolderIsRepo`: `detail` is the repository occupying the account folder.
 */
export type RepoMoveFailure = ReorganizeResult['failed'][number]['reason']

/** What the check after a move found wrong in the new folder. */
export type RepoCheckProblem = ReorganizeResult['suspect'][number]['problem']

/** Sent while the moves run, so the dialog can show each folder as it goes. */
export interface RepoMoveProgress {
  from: string
  /** `checking`: moved, being looked at in its new folder; `suspect`: moved, but that check found a problem. */
  state: 'moving' | 'checking' | 'moved' | 'suspect' | 'failed'
}

