import type { RecentReposData } from './git'

/** Moving a repository to <root>/<account>/<folder>. Confirmation must preserve both previewed paths. */
export interface RepoMove {
  from: string
  to: string
}

export type RepoSkipReason = 'noRemote' | 'unknownOwner' | 'targetExists' | 'ownerFolderIsRepo' | 'hasWorktrees'

export interface ReorganizePlan {
  root: string
  /** Scanning inside a repository would move its nested folders around. */
  rootIsRepository: boolean
  /** In the order they have to run. */
  moves: RepoMove[]
  alreadyOrganized: number
  skipped: { path: string; reason: RepoSkipReason; target?: string }[]
}

/**
 * `stranded`: couldn't finish or undo the move; `detail` says where the repository is now.
 * `ownerFolderIsRepo`: `detail` is the repository occupying the account folder.
 */
export type RepoMoveFailure = 'inUse' | 'targetExists' | 'ownerFolderIsRepo' | 'planChanged' | 'stranded' | 'other'

/** What the check after a move found wrong in the new folder. */
export type RepoCheckProblem = 'leftBehind' | 'notRepository' | 'headChanged' | 'remoteChanged' | 'statusFails'

/** Sent while the moves run, so the dialog can show each folder as it goes. */
export interface RepoMoveProgress {
  from: string
  /** `checking`: moved, being looked at in its new folder; `suspect`: moved, but that check found a problem. */
  state: 'moving' | 'checking' | 'moved' | 'suspect' | 'failed'
}

export interface ReorganizeResult {
  moved: RepoMove[]
  failed: { from: string; to: string; reason: RepoMoveFailure; detail?: string }[]
  /** Moved (so also in `moved`), but the check in the new folder found something wrong. */
  suspect: { from: string; to: string; problem: RepoCheckProblem; detail?: string }[]
  recent: RecentReposData
  /** The folders moved, but the list of recents couldn't be updated. */
  recentError?: string
}
