import { allTranslations } from './i18n'
import type { BranchIntegration } from './generated/BranchIntegration'
import type { CloneProgress } from './generated/CloneProgress'
import type { CommitRef } from './generated/CommitRef'
import type { CommitStats } from './generated/CommitStats'
import type { CommitSummary } from './generated/CommitSummary'
import type { RebaseStep } from './generated/RebaseStep'
import type { RepoStatus } from './generated/RepoStatus'
import type { RepoUpdateResult } from './generated/RepoUpdateResult'
import type { RepoUpdateStatus as RepoUpdateStatusReply } from './generated/RepoUpdateStatus'
import type { StatusEntry } from './generated/StatusEntry'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { BlameCommit } from './generated/BlameCommit'
export type { BlameLine } from './generated/BlameLine'
export type { BranchDeleteCheck } from './generated/BranchDeleteCheck'
export type { BranchDeletionResult } from './generated/BranchDeletionResult'
export type { BranchInfo } from './generated/BranchInfo'
export type { BranchIntegration } from './generated/BranchIntegration'
export type { BranchIntegrationReport } from './generated/BranchIntegrationReport'
export type { BranchOverview } from './generated/BranchOverview'
export type { CaseCollision } from './generated/CaseCollision'
export type { CaseCollisionVersion } from './generated/CaseCollisionVersion'
export type { ChurnPoint } from './generated/ChurnPoint'
export type { CloneOutcome } from './generated/CloneOutcome'
export type { CloneProgress } from './generated/CloneProgress'
export type { CommitDetails } from './generated/CommitDetails'
export type { CommitFile } from './generated/CommitFile'
export type { CommitFileStat } from './generated/CommitFileStat'
export type { CommitRange } from './generated/CommitRange'
export type { CommitRef } from './generated/CommitRef'
export type { CommitStats } from './generated/CommitStats'
export type { CommitSummary } from './generated/CommitSummary'
export type { CommitTarget } from './generated/CommitTarget'
export type { ConflictSides } from './generated/ConflictSides'
export type { FileBlame } from './generated/FileBlame'
export type { FileHistoryLocation } from './generated/FileHistoryLocation'
export type { FileHotspot } from './generated/FileHotspot'
export type { FileLineStat } from './generated/FileLineStat'
export type { FileTimelineEntry } from './generated/FileTimelineEntry'
export type { GitIdentity } from './generated/GitIdentity'
export type { GitResult } from './generated/GitResult'
export type { GraphCommit } from './generated/GraphCommit'
export type { LocalRebaseBlock } from './generated/LocalRebaseBlock'
export type { LocalRebaseInfo } from './generated/LocalRebaseInfo'
export type { LocalRebaseResult } from './generated/LocalRebaseResult'
export type { RebaseStep } from './generated/RebaseStep'
export type { RecentReposData } from './generated/RecentReposData'
export type { RecentRepository } from './generated/RecentRepository'
export type { RepoChurn } from './generated/RepoChurn'
export type { RepoGroup } from './generated/RepoGroup'
export type { RepoStatus } from './generated/RepoStatus'
export type { RepoUpdateResult } from './generated/RepoUpdateResult'
export type { StashEntry } from './generated/StashEntry'
export type { StatusEntry } from './generated/StatusEntry'
export type { TagInfo } from './generated/TagInfo'
export type { WorkingTreeStats } from './generated/WorkingTreeStats'
export type { WorktreeInfo } from './generated/WorktreeInfo'

/** `source` for resolveCaseCollision: keep what is on disk now. */
export const CASE_COLLISION_DISK_SOURCE = ':disk'

/**
 * - merged: every commit of the branch is reachable from the base.
 * - equivalent: it has commits of its own, but their changes already landed on
 *   the base under other hashes (squash or rebase merge) — git alone still
 *   reports these as "not merged".
 * - unmerged: it carries work the base does not have.
 */
export type BranchIntegrationState = BranchIntegration['state']

/** A git operation that stopped midway (on conflicts, usually), waiting to be continued or aborted. */
export type GitOperation = NonNullable<RepoStatus['operation']>

/** ours: index stage 2 (HEAD); theirs: stage 3 (what is coming in). */
export type ConflictSide = 'ours' | 'theirs'

// Phases `git clone --progress` reports on stderr, in the order they occur.
export type ClonePhase = CloneProgress['phase']

/** 'checking' is the UI's own: the placeholder until the backend answers. */
export type RepoUpdateState = RepoUpdateStatusReply['state'] | 'checking'

// Snapshot of "how far is this repo from the remote's default branch", used by
// the recent-repos list on the initial screen. Every count is measured after a
// real `git fetch`, so unlike the porcelain ahead/behind it is not stale.
export interface RepoUpdateStatus extends Omit<RepoUpdateStatusReply, 'state' | 'lastCommit'> {
  state: RepoUpdateState
  /**
   * Counts come from the remote-tracking refs as of the last fetch while a
   * fresh fetch is still running — shown right away, but not acted upon.
   */
  refreshing?: boolean
  /** Left out until the backend answers. */
  lastCommit?: RepoUpdateStatusReply['lastCommit']
}

export type RepoUpdateOutcome = RepoUpdateResult['outcome']

/** A ref pointing at a commit, as git decorates it in the log. */
export type CommitRefKind = CommitRef['kind']

export interface CommitSummaryWithStats extends CommitSummary, CommitStats {}

export type RebaseAction = RebaseStep['action']

/**
 * A checkout git refused: because it would overwrite local changes
 * (`blockingFiles`), or because the branch is checked out in another worktree
 * (`worktreePath`).
 */
export type SwitchBranchResult =
  /** `leftBehind`: the last commit made on no branch, which nothing points to any more. */
  | { switched: true; leftBehind?: string }
  | { switched: false; blockingFiles: string[] }
  | { switched: false; worktreePath: string }

/**
 * Branch and folder from git's refusal to touch a branch open in another
 * worktree, or null for any other message. Covers checkout ("'x' is already
 * used by worktree at 'p'", older gits: "is already checked out at") and
 * delete ("cannot delete branch 'x' used by worktree at 'p'"). Expects git's
 * untranslated output.
 */
export function parseWorktreeConflict(message: string): { branch: string; path: string } | null {
  // Names may hold apostrophes: the branch runs to the last quote before the
  // phrase (branch names have no spaces), the folder to the quote ending the line.
  const match = /'(\S+)'\s+(?:is already\s+)?(?:used by worktree|checked out) at '(.+)'\s*$/im.exec(message)
  return match ? { branch: match[1], path: match[2] } : null
}

/**
 * Branch a stash was made on, from git's own subject: "On <branch>: <message>"
 * or "WIP on <branch>: <hash> <subject>". Null for anything else.
 */
export function stashBranchName(subject: string): string | null {
  const match = /^(?:WIP on|On) ([^:]+):/.exec(subject)
  return match ? match[1] : null
}

// Two-char codes git status uses for unmerged paths (not the usual
// independent X/Y semantics — these are special-cased by git itself).
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

export function isConflicted(entry: StatusEntry): boolean {
  return CONFLICT_CODES.has(entry.index + entry.worktree)
}

/**
 * Field-by-field equality for two status snapshots. The background poll fetches
 * a fresh object every few seconds; storing it only when something changed keeps
 * every `status` subscriber from re-rendering on an idle repository.
 */
function caseCollisionKey(status: RepoStatus): string {
  return JSON.stringify(status.caseCollisions ?? [])
}

export function sameRepoStatus(a: RepoStatus | null, b: RepoStatus | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.branch !== b.branch ||
    a.ahead !== b.ahead ||
    a.behind !== b.behind ||
    a.upstream !== b.upstream ||
    Boolean(a.mergeInProgress) !== Boolean(b.mergeInProgress) ||
    (a.operation ?? null) !== (b.operation ?? null) ||
    a.entries.length !== b.entries.length ||
    caseCollisionKey(a) !== caseCollisionKey(b)
  ) {
    return false
  }
  return a.entries.every((entry, i) => {
    const other = b.entries[i]
    return (
      entry.path === other.path &&
      entry.index === other.index &&
      entry.worktree === other.worktree &&
      entry.renamedFrom === other.renamedFrom
    )
  })
}

// Thrown by main's push when the remote is "ahead" only because the user
// rewrote already-pushed commits locally (undo last commit / amend). The
// renderer recognises it by its text (in any app language, since the main
// process may have thrown it before a language switch) and offers a force push.
export function isHistoryRewrittenMessage(message: string): boolean {
  return allTranslations((m) => m.main.git.historyRewritten).some((text) => message.includes(text))
}

/**
 * The branch on origin a push from here lands on, or null when the push goes
 * somewhere else. `git push` follows the upstream, which need not share the
 * local name (main tracking origin/master) or even live on origin (a fork's
 * remote); with none yet, the app publishes the branch to origin as is.
 */
/**
 * Remote-tracking names worth offering for checkout. `origin/feature` is hidden
 * once a local `feature` exists — that checkout would only recreate it.
 * `upstream/feature` stays: a local `feature` does not contain the other
 * remote's commits. A local branch already named `upstream/feature` covers it.
 */
export function remoteBranchesToOffer(remoteBranches: readonly string[], localNames: readonly string[]): string[] {
  const local = new Set(localNames)
  return remoteBranches.filter((remote) => {
    if (local.has(remote)) return false
    const slash = remote.indexOf('/')
    if (slash <= 0) return true
    const remoteName = remote.slice(0, slash)
    const short = remote.slice(slash + 1)
    return !(remoteName === 'origin' && local.has(short))
  })
}

export function pushTargetBranch(status: Pick<RepoStatus, 'branch' | 'upstream'>): string | null {
  if (!status.branch) return null
  if (!status.upstream) return status.branch
  return status.upstream.startsWith('origin/') ? status.upstream.slice('origin/'.length) : null
}

