import { allTranslations } from './i18n'

export interface GitResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

export interface StatusEntry {
  path: string
  index: string
  worktree: string
  renamedFrom?: string
}

export interface RepoStatus {
  entries: StatusEntry[]
  branch: string | null
  ahead: number
  behind: number
  upstream: string | null
  /**
   * A merge was started and not yet committed or aborted (MERGE_HEAD exists).
   * Once every conflict is resolved this can be the only thing left — even with
   * nothing to stage, when the resolution kept the current branch's version.
   */
  mergeInProgress?: boolean
  /** The merge, rebase, cherry-pick or revert that stopped midway, if any. */
  operation?: GitOperation | null
  /**
   * Tracked paths that differ only in letter case (agents.md and AGENTS.md),
   * listed when one of them shows up as changed. Only on a case-insensitive
   * disk (core.ignorecase), where they share one file.
   */
  caseCollisions?: CaseCollision[]
}

/** One of the paths in a case collision, as the index holds it. */
export interface CaseCollisionVersion {
  path: string
  /** Index blob id. */
  blob: string
  mode: string
  /** Line count of this version; null for a binary file. */
  lines: number | null
  /** The one file on disk holds exactly this version right now. */
  onDisk: boolean
}

/**
 * Two or more tracked paths that differ only in letter case. On a
 * case-insensitive disk they are one file, so git always sees it as a change
 * to one of them — and restoring that path only moves the change to the other.
 * The fix is keeping a single path, with the content chosen by the user.
 */
export interface CaseCollision {
  versions: CaseCollisionVersion[]
  /** The name the shared file has on disk; null when it is missing. */
  diskPath: string | null
  /** The disk file matches none of the versions: it holds uncommitted edits. */
  diskEdited: boolean
  /** Line count of the disk file when it is edited and not binary. */
  diskLines: number | null
}

/** `source` for resolveCaseCollision: keep what is on disk now. */
export const CASE_COLLISION_DISK_SOURCE = ':disk'

export interface BranchInfo {
  name: string
  isCurrent: boolean
  /**
   * Folder of another worktree that has this branch checked out. Git refuses
   * to check out (or delete) a branch that is open in another folder, so the
   * branch is opened there instead.
   */
  worktreePath?: string
  /** That worktree's folder no longer exists: `git worktree prune` frees the branch. */
  worktreeMissing?: boolean
}

/** One entry of `git worktree list`: a folder with its own checkout of the repository. */
export interface WorktreeInfo {
  path: string
  /** Short branch name; null when the worktree is on a detached HEAD (or bare). */
  branch: string | null
  head: string
  /** The repository's original folder; the others are linked worktrees. */
  isMain: boolean
  /** The folder open in the app. */
  isCurrent: boolean
  locked: boolean
  /** Its folder is gone; `git worktree prune` removes the leftover entry. */
  missing: boolean
}

/**
 * - merged: every commit of the branch is reachable from the base.
 * - equivalent: it has commits of its own, but their changes already landed on
 *   the base under other hashes (squash or rebase merge) — git alone still
 *   reports these as "not merged".
 * - unmerged: it carries work the base does not have.
 */
export type BranchIntegrationState = 'merged' | 'equivalent' | 'unmerged'

export interface BranchIntegration {
  /** Short name: "feature/x" for a local branch, "origin/feature/x" for a remote one. */
  name: string
  /** A remote-tracking branch with no local branch of the same name. */
  remoteOnly: boolean
  isCurrent: boolean
  /** Upstream of a local branch ("origin/feature/x"), or null when it was never published. */
  upstream: string | null
  /** The upstream is configured but no longer exists on the remote (deleted after a merge, usually). */
  upstreamGone: boolean
  /** Commits on the branch that are not reachable from the base. */
  ahead: number
  /** Commits on the base that the branch does not have. */
  behind: number
  /** Short hash of the branch tip — enough to recreate it after a delete. */
  tip: string
  lastCommitDate: string
  lastCommitSummary: string
  state: BranchIntegrationState
  /** For 'equivalent': the base commit that carries the same changes. */
  equivalentCommit?: string
}

export interface BranchIntegrationReport {
  /** The ref everything was compared against, e.g. "origin/main" or "main". */
  base: string
  /** Branch names that can never be deleted through the agent (lowercase). */
  protectedNames: string[]
  branches: BranchIntegration[]
}

/** What deleting one local branch would lose, checked against the base before asking. */
export interface BranchDeleteCheck {
  /** The ref the branch was compared against, e.g. "origin/main". */
  base: string
  branch: BranchIntegration
  /** For 'unmerged': the commits missing from the base, newest first (capped). */
  missingCommits: { hash: string; date: string; summary: string }[]
  /**
   * Commits on neither the base nor the branch's upstream: what a delete
   * would actually lose. Null when there is no upstream (never published, or
   * deleted on the remote) — then every missing commit lives only here.
   */
  localOnly: number | null
  /**
   * Commits on origin/<name> that are on neither the base nor the local
   * branch: what deleting the remote branch too would lose. Null when the
   * branch does not track origin/<same name> (or it is gone there).
   */
  remoteOnly: number | null
  /** The origin/<name> commit remoteOnly was counted at: the remote delete only goes ahead while origin still has it. */
  remoteTip: string | null
}

/** A git operation that stopped midway (on conflicts, usually), waiting to be continued or aborted. */
export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

/** ours: index stage 2 (HEAD); theirs: stage 3 (what is coming in). */
export type ConflictSide = 'ours' | 'theirs'

/** Whether each side of a conflict still has the file; false means that side deleted it. */
export interface ConflictSides {
  ours: boolean
  theirs: boolean
}

export interface BranchDeletionResult {
  name: string
  deleted: boolean
  /** Tip before the delete, for `git branch <name> <tip>` if it was a mistake. */
  tip?: string
  /** Why it was refused or failed. */
  reason?: string
}

export interface GitIdentity {
  name: string | null
  email: string | null
}

// Phases `git clone --progress` reports on stderr, in the order they occur.
export type ClonePhase = 'counting' | 'compressing' | 'receiving' | 'resolving' | 'checkingOut'

export interface CloneProgress {
  destination: string
  phase: ClonePhase
  percent: number
  objects: number
  totalObjects: number
  /** Already formatted by git ("5.43 MiB"); null outside the download phase. */
  transferred: string | null
  /** Already formatted by git ("1.20 MiB/s"); null outside the download phase. */
  rate: string | null
}

/** Cancelling is a normal outcome, not an error — real failures still throw. */
export type CloneOutcome = { status: 'ok' } | { status: 'cancelled' }

export type RepoUpdateState =
  | 'checking'
  | 'upToDate'
  | 'behind'
  | 'diverged'
  | 'noRemote'
  | 'noDefaultBranch'
  | 'failed'

// Snapshot of "how far is this repo from the remote's default branch", used by
// the recent-repos list on the initial screen. Every count is measured after a
// real `git fetch`, so unlike the porcelain ahead/behind it is not stale.
export interface RepoUpdateStatus {
  state: RepoUpdateState
  message: string
  /** Branch currently checked out, or null when detached / no commits yet. */
  branch: string | null
  /** Remote default branch name without the `origin/` prefix ('main', 'master', …). */
  defaultBranch: string | null
  /** HEAD..origin/<default> — the headline "N commits behind main" number. */
  behindDefault: number
  /** origin/<default>..HEAD */
  aheadOfDefault: number
  hasLocalDefault: boolean
  /** <default>..origin/<default> — what a fast-forward would actually bring in. */
  localDefaultBehind: number
  /** origin/<default>..<default> — non-zero means the local default diverged. */
  localDefaultAhead: number
  /** Current branch vs its own upstream (kept from the previous behaviour). */
  ahead: number
  behind: number
  localChanges: number
  /** True when the local default branch can be advanced by a pure fast-forward. */
  canFastForward: boolean
  /**
   * Counts come from the remote-tracking refs as of the last fetch while a
   * fresh fetch is still running — shown right away, but not acted upon.
   */
  refreshing?: boolean
  /** HEAD's subject and committer date (ISO) — the row's "last activity". */
  lastCommit?: { subject: string; date: string } | null
}

export type RepoUpdateOutcome =
  | 'updated'
  | 'alreadyUpToDate'
  | 'skippedDirty'
  | 'skippedDiverged'
  | 'skippedNoDefault'
  | 'failed'

export interface RepoUpdateResult {
  outcome: RepoUpdateOutcome
  message: string
  commitsPulled: number
}

export interface CommitSummary {
  hash: string
  shortHash: string
  authorName: string
  authorEmail: string
  date: string
  summary: string
  body: string
}

/**
 * Where a file sits relative to the upstream, so the AI chat can be handed the
 * facts instead of guessing them (e.g. "the rejected big file is only local").
 */
export interface FileHistoryLocation {
  path: string
  upstream: string | null
  /**
   * Unpublished commits that add or change the file (deletions excluded),
   * including ones on merged branches, newest first.
   */
  localCommits: { hash: string; shortHash: string; summary: string }[]
  /** How many `reset --soft HEAD~1` it takes to get past the oldest of them. */
  undoCount: number
  /** Some commit already on the upstream touches the path (maybe an older version). */
  onRemote: boolean
  existsOnDisk: boolean
  inIndex: boolean
}

export interface CommitFile {
  /** For a rename or copy, the new name. */
  path: string
  status: string
  /** A rename's or copy's previous name. */
  oldPath?: string
}

export interface CommitDetails extends CommitSummary {
  parents: string[]
}

/** A ref pointing at a commit, as git decorates it in the log. */
export type CommitRefKind = 'head' | 'local' | 'remote' | 'tag'

export interface CommitRef {
  /** Short name: "main", "origin/main", "v1.2.0", or "HEAD" when detached. */
  name: string
  kind: CommitRefKind
  /** The local branch HEAD points at. */
  current?: boolean
}

/** A commit of the History graph: every branch, remote and tag, newest first. */
export interface GraphCommit extends CommitSummary {
  parents: string[]
  refs: CommitRef[]
  /**
   * Not reachable from any remote-tracking ref — never pushed. Left out when
   * the repository has no remote (nothing could have been pushed anywhere).
   */
  unpublished?: boolean
}

export interface CommitStats {
  additions: number
  deletions: number
  files: number
}

export interface CommitSummaryWithStats extends CommitSummary, CommitStats {}

export interface CommitFileStat {
  path: string
  status: string
  additions: number
  deletions: number
  binary: boolean
}

/** Commits on `head` that `base` does not have, newest first. */
export interface CommitRange {
  commits: CommitSummary[]
  /** Full count — `commits` is capped. */
  total: number
}

export interface BlameCommit {
  hash: string
  shortHash: string
  authorName: string
  /** ISO date of the authoring. */
  date: string
  summary: string
  /** Lines not committed yet (the all-zero hash git uses for the working tree). */
  uncommitted: boolean
}

export interface BlameLine {
  /** 1-based line number in the blamed version. */
  line: number
  content: string
  hash: string
}

export interface FileBlame {
  path: string
  /** The revision blamed, or null for the working tree. */
  rev: string | null
  lines: BlameLine[]
  commits: Record<string, BlameCommit>
  totalLines: number
  /** Only the first lines were kept (very large files). */
  truncated: boolean
}

export interface FileTimelineEntry extends CommitSummary {
  additions: number
  deletions: number
}

export interface TagInfo {
  name: string
  /** Commit the tag points at (peeled for annotated tags). */
  target: string
  shortTarget: string
  date: string
  annotated: boolean
  /** First line of the annotation, empty for lightweight tags. */
  message: string
}

export type RebaseAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop'

export interface RebaseStep {
  hash: string
  action: RebaseAction
  /** New message for reword; optional combined message for squash. */
  message?: string
}

export type LocalRebaseBlock = 'detached' | 'dirty' | 'operationInProgress' | 'merges' | 'root' | 'tooFew' | 'tooMany'

/**
 * The commits the app lets the user reorganize: those of the current branch
 * that no remote has yet. Anything already published is off limits, which is
 * what keeps a reorganization from ever rewriting shared history.
 */
/**
 * The commit an approval card stands for: the branch ('' when detached), HEAD
 * ('' before the first commit) and tree it was built on, and the paths the
 * commit stages itself (none: exactly what was already staged).
 */
export interface CommitTarget {
  branch: string
  head: string
  tree: string
  paths: string[]
}

export interface LocalRebaseInfo {
  branch: string | null
  head: string | null
  /** Parent of the oldest local commit; the new history is rebuilt on it. */
  base: string | null
  /** Oldest first, the order a rebase replays them. */
  commits: CommitSummary[]
  blocked: LocalRebaseBlock | null
}

export interface LocalRebaseResult {
  newHead: string
  /** Commits on the branch after the reorganization (from the base). */
  commitCount: number
}

/** A user-created folder on the initial screen. Purely an organisation device. */
export interface RepoGroup {
  id: string
  name: string
  collapsed: boolean
}

export interface RecentRepository {
  name: string
  path: string
  /** null = loose, in the "Sem pasta" section. */
  groupId: string | null
  /** Recomputed on every list(); never persisted. */
  missing: boolean
}

export interface RecentReposData {
  groups: RepoGroup[]
  repos: RecentRepository[]
}

/**
 * A checkout git refused: because it would overwrite local changes
 * (`blockingFiles`), or because the branch is checked out in another worktree
 * (`worktreePath`).
 */
export type SwitchBranchResult =
  | { switched: true }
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
 * Files listed under git's "would be overwritten by checkout:" headers (tracked
 * changes and untracked files alike), or null when the failure is something
 * else. Expects git's untranslated output — the caller runs it with LC_ALL=C.
 */
export function parseCheckoutBlockers(stderr: string): string[] | null {
  const files: string[] = []
  let inList = false
  let matched = false
  for (const line of stderr.split(/\r?\n/)) {
    if (/would be overwritten by checkout:\s*$/.test(line)) {
      inList = true
      matched = true
    } else if (inList && line.startsWith('\t')) {
      files.push(line.trim())
    } else {
      inList = false
    }
  }
  return matched ? files : null
}

/**
 * Branch a stash was made on, from git's own subject: "On <branch>: <message>"
 * or "WIP on <branch>: <hash> <subject>". Null for anything else.
 */
export function stashBranchName(subject: string): string | null {
  const match = /^(?:WIP on|On) ([^:]+):/.exec(subject)
  return match ? match[1] : null
}

export interface StashEntry {
  /** stash@{n}: shifts when an older or newer stash is popped or dropped. */
  ref: string
  /** The stash commit: what identifies this stash across those shifts. */
  hash: string
  message: string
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

/** Lines added/removed in one file of the working tree or the index. */
export interface FileLineStat {
  path: string
  additions: number
  deletions: number
  binary: boolean
}

export interface WorkingTreeStats {
  staged: FileLineStat[]
  unstaged: FileLineStat[]
}

/** One local branch at a glance — when it last moved and how it sits against its upstream. */
export interface BranchOverview {
  name: string
  isCurrent: boolean
  /** Committer date of the tip, ISO 8601. */
  date: string
  subject: string
  upstream: string | null
  ahead: number
  behind: number
  /** The upstream was deleted on the remote. */
  gone: boolean
}

export interface ChurnPoint {
  date: string
  additions: number
  deletions: number
}

export interface FileHotspot {
  path: string
  commits: number
  additions: number
  deletions: number
}

/** Line churn of a period: one point per commit plus the files touched most often. */
export interface RepoChurn {
  commits: ChurnPoint[]
  hotspots: FileHotspot[]
  truncated: boolean
}
