import { create } from 'zustand'
import type { PublishRepositoryInput, PublishRepositoryResult } from '../../../shared/github'
import type { ReorganizeResult, RepoMove } from '../../../shared/repoOrganize'
import {
  isConflicted,
  isHistoryRewrittenMessage,
  parseWorktreeConflict,
  remoteBranchesToOffer,
  sameRepoStatus,
  stashBranchName
} from '../../../shared/git'
import type {
  BranchInfo,
  CommitFile,
  CommitTarget,
  ConflictSide,
  GitResult,
  GraphCommit,
  RebaseStep,
  RecentReposData,
  RecentRepository,
  RepoGroup,
  RepoStatus,
  RepoUpdateResult,
  RepoUpdateStatus,
  StashEntry,
  StatusEntry
} from '../../../shared/git'
import {
  checkRepoUpdate,
  checkingPlaceholder,
  failedCheck,
  runWithConcurrency,
  scanReposForUpdates,
  reposNeedingFetch
} from '../lib/recentRepoScan'
import { useAppSettingsStore } from './appSettingsStore'
import { getT } from '../lib/i18n'
import { directPushBlock } from '../lib/branchProtection'
import { readConflictedFile } from '../lib/conflicts'
import { basename, displayFolder, isInsidePath, joinPath, pathKey } from '../lib/path'
import { extractHunkPatch, parseFileDiff } from '../../../shared/patch'

export type ViewName = 'changes' | 'history' | 'stash' | 'pullRequests' | 'actions' | 'collaborators' | 'dashboard' | 'messages' | 'settings' | 'about'

interface SelectedFile {
  path: string
  staged: boolean
  conflicted: boolean
}

interface SelectedCommit {
  hash: string
  files: CommitFile[]
  selectedPath: string | null
}

interface RepoState {
  currentRepoPath: string | null
  recentRepos: RecentRepository[]
  /** User-created folders on the initial screen, in creation order. */
  repoGroups: RepoGroup[]
  recentRepoChecks: Record<string, RepoUpdateStatus>
  /** Paths ticked in the recent-repos list for the batch update. */
  selectedRepoPaths: string[]
  /** Outcome of the last batch update, per repo path. */
  batchUpdateResults: Record<string, RepoUpdateResult>
  isBatchUpdating: boolean
  status: RepoStatus | null
  branches: BranchInfo[]
  /** origin/* branches with no local branch of the same name. */
  remoteBranches: string[]
  /** Set when a push was refused because already-pushed commits were rewritten locally. */
  forcePushPrompt: { branch: string } | null
  /** A switch git refused because it would overwrite these local changes. */
  switchBlocked: { from: string; target: string; remote: boolean; files: string[] } | null
  /**
   * A switch git refused because the branch is checked out in another
   * worktree; `missing` when that worktree's folder no longer exists.
   */
  worktreeBlocked: { target: string; path: string; missing: boolean } | null
  /** Just switched onto a branch that has changes parked in a stash. */
  branchStashHint: { repoPath: string; branch: string } | null
  /** Every branch, remote and tag with parents and refs — the History graph's input. */
  log: GraphCommit[]
  /** Commit the History view should scroll to and flash (set by the agent's show_in_history). */
  historyFocus: { hash: string; nonce: number } | null
  /** File whose timeline/blame dialog is open, optionally on one line. */
  fileInsight: { path: string; line?: number; nonce: number } | null
  rebasePlannerOpen: boolean
  stashes: StashEntry[]
  view: ViewName
  /**
   * Asked before setView leaves the view on screen, by a view with unsaved work that would go with it.
   * It returns true when it takes over (to confirm first), and then calls `leave` once the user agrees.
   */
  leaveViewGuard: ((leave: () => void) => boolean) | null
  /** Runs `leave` now, or once the view that would lose something agrees. */
  leaveView: (leave: () => void | Promise<void>) => void
  selectedFile: SelectedFile | null
  diffText: string
  conflictContent: string | null
  selectedCommit: SelectedCommit | null
  commitDiffText: string
  lastFetchedAt: number | null
  logPath: string | null
  /** History shows the checked-out branch ('branch') or every branch, remote and tag ('all'). */
  logScope: 'branch' | 'all'
  isBusy: boolean
  /** A hunk apply is in flight; hunk indexes from the current diff are stale until it settles. */
  isHunkBusy: boolean
  error: string | null
  /**
   * The commit form's text. Kept here rather than in ChangesView so a draft
   * survives switching tabs (the view unmounts); cleared per repository.
   */
  commitSummary: string
  commitDescription: string
  setCommitDraft: (draft: { summary?: string; description?: string }) => void

  loadRecentRepos: () => Promise<void>
  createRepoGroup: (name: string) => Promise<void>
  renameRepoGroup: (id: string, name: string) => Promise<void>
  deleteRepoGroup: (id: string) => Promise<void>
  moveRepoToGroup: (path: string, groupId: string | null) => Promise<void>
  toggleRepoGroupCollapsed: (id: string) => Promise<void>
  scanRecentRepos: () => Promise<void>
  /**
   * Re-measures every recent repo in the background without the "checking"
   * placeholders, writing only what changed — keeps the start screen in step
   * with edits made outside the app. `fetch` also refreshes remote refs.
   */
  refreshRecentRepoChecks: (options?: { fetch?: boolean }) => Promise<void>
  addRecentRepositories: (paths: string[]) => Promise<void>
  removeRecentRepo: (path: string) => Promise<void>
  openRepository: (path: string) => Promise<void>
  createRepository: (path: string, options?: { initialCommit?: boolean; publish?: boolean }) => Promise<void>
  /** Set by "create and publish": the top bar opens the publish dialog once the repo is open. */
  publishPrompt: boolean
  clearPublishPrompt: () => void
  /** With `upstreamUrl` (a fork's original), adds it as the `upstream` remote before opening. */
  cloneRepository: (url: string, destination: string, options?: { upstreamUrl?: string; upstreamBranch?: string }) => Promise<'ok' | 'cancelled' | 'failed'>
  cancelClone: (destination: string) => Promise<void>
  reorganizeRepositories: (rootPath: string, confirmedMoves: RepoMove[]) => Promise<ReorganizeResult>
  closeRepository: () => void
  refreshStatus: () => Promise<void>
  refreshBranches: () => Promise<void>
  refreshLog: () => Promise<void>
  refreshStashes: () => Promise<void>
  setView: (view: ViewName) => void
  selectFile: (path: string, staged: boolean) => Promise<void>
  clearSelectedFile: () => void
  stagePaths: (paths: string[]) => Promise<void>
  unstagePaths: (paths: string[]) => Promise<void>
  discardPaths: (paths: string[]) => Promise<void>
  ignorePatterns: (patterns: string[], paths: string[], stopTracking: boolean) => Promise<void>
  /** Keeps one path of a case collision (agents.md / AGENTS.md); `source` picks the content. */
  resolveCaseCollision: (keepPath: string, source: string) => Promise<boolean>
  /** `expected`: the commit an approval card showed; main stages its paths and commits only if nothing moved. */
  /** Whether the commit was made: a push after it can still fail, in `error`. */
  commitChanges: (summary: string, description: string, expected?: CommitTarget, api?: Window['api']) => Promise<boolean>
  /** Creates the repo on GitHub, sets origin and pushes; null (with `error` set) on failure. */
  publishRepository: (input: PublishRepositoryInput, api?: Window['api']) => Promise<PublishRepositoryResult | null>
  /** With `expectedHash`, refuses unless HEAD is still that commit and unpublished. */
  undoLastCommit: (expectedHash?: string, api?: Window['api']) => Promise<void>
  amendCommit: (summary?: string, description?: string) => Promise<void>
  applyHunk: (path: string, hunkIndex: number, action: 'stage' | 'unstage' | 'discard') => Promise<void>
  fetchRecentRepo: (path: string) => Promise<void>
  pullRecentRepo: (path: string) => Promise<void>
  toggleRepoSelection: (path: string) => void
  selectAllUpdatableRepos: () => void
  clearRepoSelection: () => void
  clearBatchResults: () => void
  updateSelectedRepos: () => Promise<void>
  setLogPath: (path: string | null) => Promise<void>
  setLogScope: (scope: 'branch' | 'all') => Promise<void>
  /**
   * Resolves true once the branch is checked out. When local changes block it,
   * `interactive` (the default) opens the stash-and-switch dialog; otherwise
   * the refusal lands in `error` — what the AI tool path wants.
   */
  switchBranch: (name: string, options?: { interactive?: boolean }) => Promise<boolean>
  /** Same contract as switchBranch, for an origin/* branch with no local counterpart yet. */
  checkoutRemoteBranch: (remoteBranch: string, options?: { interactive?: boolean }) => Promise<boolean>
  /** Shared body of switchBranch / checkoutRemoteBranch. */
  runCheckout: (target: string, remote: boolean, options?: { interactive?: boolean }) => Promise<boolean>
  /** Stashes everything on the current branch, then retries the blocked switch. */
  stashAndSwitch: () => Promise<void>
  cancelBlockedSwitch: () => void
  /** Opens another worktree's folder as the current repository. */
  openWorktree: (path: string) => Promise<void>
  /**
   * `git worktree prune` (forgets worktrees whose folder was deleted), then the
   * switch to `branch` they were blocking. Same contract as switchBranch.
   */
  pruneWorktreesAndSwitch: (branch: string, options?: { interactive?: boolean }) => Promise<boolean>
  dismissWorktreeBlocked: () => void
  restoreBranchStash: () => Promise<void>
  dismissBranchStashHint: () => void
  deleteBranch: (name: string, force: boolean) => Promise<boolean>
  /** Deletes a branch the user confirmed after its delete check; false when it failed. */
  /** remoteTip: also delete origin/<name>, only while it is still at that commit; null keeps it. */
  /** `merged`: `expectedTip` is the commit a pull request merged; a branch that is only behind it goes too. */
  deleteCheckedBranch: (name: string, expectedTip: string, remoteTip: string | null, merged?: boolean) => Promise<boolean>
  renameBranch: (oldName: string, newName: string) => Promise<void>
  forcePush: () => Promise<void>
  dismissForcePush: () => void
  createBranch: (name: string, checkout: boolean, from?: string) => Promise<void>
  /** `api`, here and in the actions the assistant also runs: its tools pass window.assistantApi. */
  mergeBranch: (branchName: string, api?: Window['api']) => Promise<void>
  /** Brings origin/<base> into <head> locally (GitHub's "Update branch"), switching to <head> first. */
  integrateBaseIntoBranch: (head: string, base: string) => Promise<void>
  revertCommit: (hash: string) => Promise<void>
  abortMerge: () => Promise<void>
  /**
   * Continues the rebase, cherry-pick or revert that stopped (or, with skip,
   * drops the commit it stopped on once resolving left it empty). git's result
   * as is: it can stop again on new conflicts. null when the call failed.
   */
  continueOperation: (skip?: boolean, api?: Window['api']) => Promise<GitResult | null>
  sync: () => Promise<void>
  /** False when nothing was stashed, so the caller keeps the message. */
  pushStash: (message: string) => Promise<boolean>
  /** hash: the stash commit the user picked; refused if ref no longer names it. */
  applyStash: (ref: string, hash?: string) => Promise<void>
  popStash: (ref: string, hash?: string) => Promise<void>
  dropStash: (ref: string, hash?: string) => Promise<void>
  /** `expected`: the text the resolution was made from; refused when the file is no longer that. */
  resolveConflict: (path: string, content: string, expected: string) => Promise<void>
  /** Keeps one side's whole file (or its deletion): for conflicts with no text blocks. */
  resolveConflictWithSide: (path: string, side: ConflictSide) => Promise<void>
  selectCommit: (hash: string) => Promise<void>
  clearSelectedCommit: () => void
  selectCommitFile: (path: string) => Promise<void>
  /** Opens History on `hash` (loading deeper history if needed); false when the commit is unknown. */
  focusCommitInHistory: (hash: string) => Promise<boolean>
  openFileInsight: (path: string, line?: number) => void
  closeFileInsight: () => void
  setRebasePlannerOpen: (open: boolean) => void
  createTag: (name: string, ref: string, message?: string) => Promise<boolean>
  pushTag: (name: string) => Promise<boolean>
  runLocalRebase: (steps: RebaseStep[], expectedHead: string, api?: Window['api']) => Promise<number | null>
  clearError: () => void
  setError: (message: string | null) => void
}

const GRAPH_LOG_LIMIT = 400
/** How much of a new, untracked file the diff pane shows. */
const NEW_FILE_PREVIEW_CHARS = 200_000
/** A diff longer than this (a dump, a generated file) takes seconds and hundreds of MB to lay out. */
const MAX_DIFF_CHARS = 10_000_000

/** What the diff pane shows for a file with no conflict. */
async function readDiff(repoPath: string, path: string, staged: boolean, entry: StatusEntry | undefined): Promise<string> {
  // git status reports an untracked directory as a single entry ending in
  // "/" (it doesn't recurse into it) — that's not a file, so reading it
  // would throw EISDIR.
  if (path.endsWith('/')) return getT().stores.untrackedFolder

  const isNewUntracked = !staged && entry?.index === '?' && entry?.worktree === '?'
  if (!isNewUntracked) return diffToShow(await window.api.git.diff(path, repoPath, staged))
  // `git diff` shows nothing for untracked files; read the raw content instead.
  // Only its head: a character takes at most 4 bytes, so this many bytes
  // still tell whether there is more than the preview shows.
  const content = await window.api.fs.readRepoFile(repoPath, path, NEW_FILE_PREVIEW_CHARS * 4 + 4)
  const preview =
    content.length > NEW_FILE_PREVIEW_CHARS ? `${content.slice(0, NEW_FILE_PREVIEW_CHARS)}\n${getT().stores.fileTruncated}` : content
  return preview || getT().stores.emptyNewFile
}

/** Whole or not at all: a hunk is staged from the text on screen. */
function diffToShow(diffText: string): string {
  return diffText.length > MAX_DIFF_CHARS ? getT().stores.diffTooLarge : diffText
}
const GRAPH_LOG_DEEP_LIMIT = 3000
let historyFocusNonce = 0

/** The order the initial screen renders cards in: each folder, then the loose ones. */
function displayOrderedRepos(state: Pick<RepoState, 'recentRepos' | 'repoGroups'>): RecentRepository[] {
  const ordered: RecentRepository[] = []
  for (const group of state.repoGroups) {
    for (const repo of state.recentRepos) if (repo.groupId === group.id) ordered.push(repo)
  }
  for (const repo of state.recentRepos) if (repo.groupId === null) ordered.push(repo)
  return ordered
}

/** Both halves of a recentRepos:* response always land together. */
function applyRecentData(
  set: (partial: Partial<RepoState>) => void,
  data: RecentReposData
): void {
  set({ recentRepos: data.repos, repoGroups: data.groups })
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  // git's "'x' is already used by worktree at 'p'" (checkout, delete…) says
  // nothing about what to do; explain it in the user's language instead.
  const inWorktree = parseWorktreeConflict(message)
  return inWorktree ? describeWorktreeConflict(inWorktree.branch, inWorktree.path, false) : message
}

function describeWorktreeConflict(branch: string, path: string, missing: boolean): string {
  const t = getT().stores
  return missing ? t.branchInMissingWorktree(branch, displayFolder(path)) : t.branchInWorktree(branch, displayFolder(path))
}

function isHistoryRewritten(err: unknown): boolean {
  return isHistoryRewrittenMessage(describeError(err))
}

// Guards against a stale scan (from a previous mount of the recent-repos
// list) overwriting fresher results if two scans overlap.
let recentRepoScanGeneration = 0

// A check still waiting on its fetch may be stale, so it never feeds a fast-forward.
function isUpdatable(check: RepoUpdateStatus | undefined): boolean {
  return Boolean(check?.canFastForward && !check.refreshing)
}
/** Has its real answer: neither waiting for the first one nor for the fetch that confirms it. */
function isSettled(check: RepoUpdateStatus | undefined): boolean {
  return check !== undefined && check.state !== 'checking' && !check.refreshing
}
// A scan owns the rows without an answer while it runs (its `refreshing`
// results are placeholders for the fetch pass); a quiet refresh of the whole
// list never overlaps it or itself.
let recentScanInFlight = false
let quietRefreshInFlight = false

function sameCheck(a: RepoUpdateStatus | undefined, b: RepoUpdateStatus): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Measures a recent repo again with no placeholder on its row, which changes
 * only if the answer did. A failure keeps the last good answer: it may be a
 * file lock or a network blip.
 */
async function recheckQuietly(set: (partial: Partial<RepoState>) => void, get: () => RepoState, path: string, fetch: boolean): Promise<void> {
  const before = get().recentRepoChecks[path]
  const check = await checkRepoUpdate(path, fetch).catch(() => null)
  const { recentRepoChecks } = get()
  // Written by someone else meanwhile (a scan, a pull) or removed: that stands.
  if (!check || recentRepoChecks[path] !== before || sameCheck(before, check)) return
  set({ recentRepoChecks: { ...recentRepoChecks, [path]: check } })
}

// Bumped on every open/close so in-flight status/log/diff refreshes for a
// previous repo cannot overwrite the newly selected one.
let repoOpenGeneration = 0
// Status reads no longer wait in main's per-repo git queue, so two of them can
// finish out of order: a background poll started before a stage/commit may
// resolve after the refresh that follows it. Only a response newer than the
// last one applied may land.
let statusRequestSeq = 0
let statusAppliedSeq = 0
// A diff or commit-file read started for an earlier click can resolve after
// the next one. Only the latest click may write the pane.
let selectFileSeq = 0
let selectCommitSeq = 0
let selectCommitFileSeq = 0
// graphLog does not wait in main's git queue either: switching the scope or the
// file filter back and forth can land the older, slower answer last.
let refreshLogSeq = 0
// Same for branches and stashes: an App branch-switch effect and an action's
// own refresh can overlap on the same repo.
let refreshBranchesSeq = 0
let refreshStashesSeq = 0

/** Opens `path` once the view on screen lets the user go; false while it still asks. */
async function leaveAndOpen(get: () => RepoState, path: string): Promise<boolean> {
  let opening: Promise<void> | undefined
  get().leaveView(() => (opening = get().openRepository(path)))
  await opening
  return opening !== undefined
}

/**
 * Reads the diff on screen again: the file may have been edited, or the rest of it staged, since it
 * was opened. Quiet: a failure here is one the next click on the file shows. A conflict is left
 * alone, for the resolver holds choices made over the text it read.
 */
async function refreshOpenDiff(set: (partial: Partial<RepoState>) => void, get: () => RepoState): Promise<void> {
  const { currentRepoPath, selectedFile, status, view, isHunkBusy, diffText: shown } = get()
  if (!currentRepoPath || !selectedFile || selectedFile.conflicted || view !== 'changes' || isHunkBusy) return
  // Megabytes read at every poll, to say the same.
  if (shown === getT().stores.diffTooLarge) return
  const { path, staged } = selectedFile
  const entry = status?.entries.find((e) => e.path === path)
  // Gone from its side of the list: the view picks another file by itself.
  if (!entry || isConflicted(entry) || (staged ? entry.index : entry.worktree) === ' ') return
  try {
    const diffText = await readDiff(currentRepoPath, path, staged, entry)
    if (get().selectedFile === selectedFile && !get().isHunkBusy && get().diffText !== diffText) set({ diffText })
  } catch {
    // Shown when the file is opened.
  }
}

/**
 * What an action on `path`, the open repository, may still say once it ends.
 * After the user opened another one, its result is not about what is on
 * screen; only a failure is shown, naming the repository it came from.
 */
function inOpenRepo(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  path: string
): {
  left: () => boolean
  set: (partial: Partial<RepoState>) => void
  fail: (err: unknown) => void
  done: () => void
  hasConflicts: () => Promise<boolean>
} {
  const generation = repoOpenGeneration
  const left = (): boolean => get().currentRepoPath !== path
  return {
    left,
    set: (partial) => {
      if (!left()) set(partial)
    },
    fail: (err) => {
      const message = describeError(err)
      set({ error: left() ? `${basename(path)}: ${message}` : message })
    },
    // Whatever opened or closed a repository since then clears isBusy itself.
    done: () => {
      if (generation === repoOpenGeneration) set({ isBusy: false })
    },
    hasConflicts: async () => {
      const status = left() ? await window.api.git.status(path) : get().status
      return status?.entries.some(isConflicted) ?? false
    }
  }
}

export const useRepoStore = create<RepoState>((set, get) => ({
  currentRepoPath: null,
  recentRepos: [],
  repoGroups: [],
  recentRepoChecks: {},
  selectedRepoPaths: [],
  batchUpdateResults: {},
  isBatchUpdating: false,
  status: null,
  branches: [],
  remoteBranches: [],
  forcePushPrompt: null,
  switchBlocked: null,
  worktreeBlocked: null,
  branchStashHint: null,
  log: [],
  historyFocus: null,
  fileInsight: null,
  rebasePlannerOpen: false,
  stashes: [],
  view: 'changes',
  leaveViewGuard: null,
  selectedFile: null,
  diffText: '',
  conflictContent: null,
  selectedCommit: null,
  commitDiffText: '',
  lastFetchedAt: null,
  logPath: null,
  logScope: 'branch',
  isBusy: false,
  isHunkBusy: false,
  error: null,
  commitSummary: '',
  commitDescription: '',
  setCommitDraft: (draft) =>
    set((state) => ({
      commitSummary: draft.summary ?? state.commitSummary,
      commitDescription: draft.description ?? state.commitDescription
    })),

  loadRecentRepos: async () => {
    applyRecentData(set, await window.api.recentRepos.list())
    // Back on the start screen: what is known stays, and only what changed moves.
    const returning = get().recentRepos.some((r) => isSettled(get().recentRepoChecks[r.path]))
    void get()
      .scanRecentRepos()
      .then(() => (returning ? get().refreshRecentRepoChecks({ fetch: true }) : undefined))
  },

  // Fire-and-forget background scan of the repos with no answer yet (the rest
  // belong to refreshRecentRepoChecks) — runs a real `git fetch` against each
  // (throttled) so the commit counts against origin/<default> are
  // current, without blocking the recent-repos list from rendering. The fetch
  // only moves remote-tracking refs; no working tree is touched.
  scanRecentRepos: async () => {
    // Scanned in the order the cards are actually rendered (folders first, in
    // their own order, then the loose ones) — `recentRepos` alone is the file's
    // order, which stopped matching the screen once folders existed, so results
    // appeared to land at random.
    const checks = get().recentRepoChecks
    const repos = displayOrderedRepos(get()).filter((r) => !r.missing && !isSettled(checks[r.path]))
    // A scan still running already has all of these: starting over would only make them wait again.
    if (repos.length === 0 || (recentScanInFlight && repos.every((r) => checks[r.path]))) return
    const generation = ++recentRepoScanGeneration

    set((state) => {
      const checking: Record<string, RepoUpdateStatus> = { ...state.recentRepoChecks }
      for (const repo of repos) checking[repo.path] ??= checkingPlaceholder()
      return { recentRepoChecks: checking }
    })

    recentScanInFlight = true
    try {
      await scanReposForUpdates(
        repos.map((r) => r.path),
        (path, check) => {
          if (generation !== recentRepoScanGeneration) return
          set((state) => ({ recentRepoChecks: { ...state.recentRepoChecks, [path]: check } }))
        }
      )
    } finally {
      if (generation === recentRepoScanGeneration) recentScanInFlight = false
    }
  },

  refreshRecentRepoChecks: async (options) => {
    if (recentScanInFlight || quietRefreshInFlight || get().isBatchUpdating || get().currentRepoPath) return
    const repos = displayOrderedRepos(get()).filter((r) => !r.missing)
    if (repos.length === 0) return
    quietRefreshInFlight = true
    try {
      // No remote: a fetch has nothing to bring, the local check is the answer.
      const fetchable = options?.fetch
        ? await reposNeedingFetch(repos.map((r) => r.path).filter((p) => get().recentRepoChecks[p]?.state !== 'noRemote'))
        : null
      await runWithConcurrency(
        repos.map((r) => r.path),
        async (path) => {
          const current = get().recentRepoChecks[path]
          // A row still waiting on its first real answer belongs to the scan.
          if (current && !isSettled(current)) return
          // A failed fetch is only re-judged by another fetch; a local pass
          // would flip the row between "error" and stale counts every tick.
          if (current?.state === 'failed' && !options?.fetch) return
          await recheckQuietly(set, get, path, Boolean(fetchable?.has(path)))
        },
        options?.fetch ? 4 : 6
      )
    } finally {
      quietRefreshInFlight = false
    }
  },

  createRepoGroup: async (name: string) => {
    try {
      applyRecentData(set, await window.api.recentRepos.createGroup(name))
    } catch (err) {
      set({ error: describeError(err) })
    }
  },

  renameRepoGroup: async (id: string, name: string) => {
    try {
      applyRecentData(set, await window.api.recentRepos.renameGroup(id, name))
    } catch (err) {
      set({ error: describeError(err) })
    }
  },

  deleteRepoGroup: async (id: string) => {
    try {
      applyRecentData(set, await window.api.recentRepos.deleteGroup(id))
    } catch (err) {
      set({ error: describeError(err) })
    }
  },

  moveRepoToGroup: async (path: string, groupId: string | null) => {
    try {
      applyRecentData(set, await window.api.recentRepos.setRepoGroup(path, groupId))
    } catch (err) {
      set({ error: describeError(err) })
    }
  },

  // Pure UI state, but persisted so a collapsed folder stays collapsed across
  // restarts — hence an IPC round-trip rather than local state.
  toggleRepoGroupCollapsed: async (id: string) => {
    const group = get().repoGroups.find((g) => g.id === id)
    if (!group) return
    try {
      applyRecentData(set, await window.api.recentRepos.setGroupCollapsed(id, !group.collapsed))
    } catch (err) {
      set({ error: describeError(err) })
    }
  },

  addRecentRepositories: async (paths: string[]) => {
    if (paths.length === 0) return
    applyRecentData(set, await window.api.recentRepos.addMany(paths))
    void get().scanRecentRepos()
  },

  removeRecentRepo: async (path: string) => {
    const data = await window.api.recentRepos.remove(path)
    set((state) => {
      const recentRepoChecks = { ...state.recentRepoChecks }
      delete recentRepoChecks[path]
      const batchUpdateResults = { ...state.batchUpdateResults }
      delete batchUpdateResults[path]
      return {
        recentRepos: data.repos,
        repoGroups: data.groups,
        recentRepoChecks,
        batchUpdateResults,
        selectedRepoPaths: state.selectedRepoPaths.filter((p) => p !== path)
      }
    })
  },

  openRepository: async (chosen: string) => {
    const generation = ++repoOpenGeneration
    set({ isBusy: true, error: null })
    try {
      // A subfolder opens its repository: git names files from the top one.
      const path = await window.api.git.repositoryRoot(chosen)
      if (!path) throw new Error(getT().stores.notARepo(chosen))
      if (generation !== repoOpenGeneration) return

      const recentData = await window.api.recentRepos.add(path)
      await window.api.settings.setLastRepositoryPath(path)
      if (generation !== repoOpenGeneration) return
      // Another repo's status, branches and log would otherwise stay on screen
      // (and drive clicks, such as opening its first file) until this one loads.
      const switching = get().currentRepoPath !== path
      set({
        ...(switching
          ? { status: null, branches: [], remoteBranches: [], log: [], stashes: [], forcePushPrompt: null, commitDiffText: '' }
          : {}),
        currentRepoPath: path,
        recentRepos: recentData.repos,
        repoGroups: recentData.groups,
        view: 'changes',
        selectedFile: null,
        diffText: '',
        conflictContent: null,
        selectedCommit: null,
        lastFetchedAt: null,
        logPath: null,
        historyFocus: null,
        fileInsight: null,
        rebasePlannerOpen: false,
        commitSummary: '',
        commitDescription: '',
        switchBlocked: null,
        worktreeBlocked: null,
        branchStashHint: null
      })
      await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog()])
    } catch (err) {
      if (generation !== repoOpenGeneration) return
      set({ error: describeError(err) })
    } finally {
      if (generation === repoOpenGeneration) set({ isBusy: false })
    }
  },

  createRepository: async (path, options = {}) => {
    set({ isBusy: true, error: null })
    try {
      await window.api.git.init(path)
      // Publishing needs a commit, so it implies the first one.
      if (options.initialCommit || options.publish) await window.api.git.initialCommit(path)
      await get().openRepository(path)
      if (options.publish) set({ publishPrompt: true })
    } catch (err) {
      const message = describeError(err)
      // The repository exists even if the first commit was refused (a
      // sensitive file in block mode): open it so the user can fix that.
      // Opening clears the error, so the reason is set after it.
      if (get().currentRepoPath !== path)
        await get()
          .openRepository(path)
          .catch(() => undefined)
      set({ error: message, isBusy: false })
    }
  },

  publishPrompt: false,
  clearPublishPrompt: () => set({ publishPrompt: false }),

  cloneRepository: async (url: string, destination: string, options?: { upstreamUrl?: string; upstreamBranch?: string }) => {
    set({ isBusy: true, error: null })
    try {
      const outcome = await window.api.git.clone(url, destination)
      // Cancelling is not a failure: no error banner, and nothing to open. The
      // success path leaves isBusy to openRepository's finally, so the cancel
      // path has to clear it itself.
      if (outcome.status === 'cancelled') {
        set({ isBusy: false })
        return 'cancelled'
      }
      // A fork's clone: link the original before opening, so its branches are
      // in the first branch list. The clone itself worked either way, so a
      // failure here opens the repository and says what is missing.
      let upstreamError: string | null = null
      if (options?.upstreamUrl) {
        await window.api.git.addUpstreamRemote(destination, options.upstreamUrl, options.upstreamBranch).catch((err: unknown) => {
          upstreamError = describeError(err)
        })
      }
      // Still in a view with unsaved work: cloned, and opened if the user lets it go.
      const opened = await leaveAndOpen(get, destination)
      if (!opened) set({ isBusy: false })
      // A clone is a full fetch — "never fetched" would be wrong right after it.
      if (get().currentRepoPath === destination) set({ lastFetchedAt: Date.now() })
      if (upstreamError && (!opened || get().currentRepoPath === destination)) set({ error: getT().clone.upstreamFailed(upstreamError) })
      return 'ok'
    } catch (err) {
      set({ error: describeError(err), isBusy: false })
      return 'failed'
    }
  },

  cancelClone: async (destination: string) => {
    await window.api.git.cancelClone(destination)
  },

  reorganizeRepositories: async (rootPath, confirmedMoves) => {
    const errorBefore = get().error
    const result = await window.api.repoOrganize.apply(rootPath, confirmedMoves)
    const follow = (path: string): string => {
      const move = result.moved.find(({ from }) => pathKey(from) === pathKey(path) || isInsidePath(from, path))
      if (!move) return path
      const suffix = path.replace(/\\/g, '/').slice(pathKey(move.from).length)
      return joinPath(move.to, move.to.includes('\\') ? suffix.replace(/\//g, '\\') : suffix)
    }
    const followKeys = <T,>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).map(([path, value]) => [follow(path), value]))

    set((state) => ({
      recentRepos: result.recent.repos,
      repoGroups: result.recent.groups,
      recentRepoChecks: followKeys(state.recentRepoChecks),
      batchUpdateResults: followKeys(state.batchUpdateResults),
      selectedRepoPaths: state.selectedRepoPaths.map(follow)
    }))

    // The open repository follows in place: reopening it would leave Settings,
    // and anything still in flight for the old path must be dropped.
    const current = get().currentRepoPath
    if (current && follow(current) !== current) {
      // A background refresh that ran between the rename and now failed on the
      // old path; its "folder is gone" error says nothing about the repository.
      repoOpenGeneration++
      set({ currentRepoPath: follow(current), error: errorBefore, isBusy: false })
      await window.api.settings.setLastRepositoryPath(follow(current))
      await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog()])
    }
    return result
  },

  closeRepository: () => {
    repoOpenGeneration++
    void window.api.settings.setLastRepositoryPath(null)
    // The one most likely to have changed: its row does not wait for the whole list.
    // A failed one is only re-judged by a fetch, as in refreshRecentRepoChecks.
    const { currentRepoPath: left, recentRepoChecks } = get()
    if (left && isSettled(recentRepoChecks[left]) && recentRepoChecks[left].state !== 'failed') void recheckQuietly(set, get, left, false)
    set({
      // An open still loading would leave the start screen disabled: its
      // finally only clears isBusy for the current generation.
      isBusy: false,
      currentRepoPath: null,
      // Messages and Settings also open without a repository: left as they are, they would cover the recent ones.
      view: 'changes',
      status: null,
      branches: [],
      remoteBranches: [],
      forcePushPrompt: null,
      switchBlocked: null,
      worktreeBlocked: null,
      branchStashHint: null,
      log: [],
      stashes: [],
      selectedFile: null,
      diffText: '',
      conflictContent: null,
      selectedCommit: null,
      commitDiffText: '',
      logPath: null,
      historyFocus: null,
      fileInsight: null,
      rebasePlannerOpen: false,
      commitSummary: '',
      commitDescription: ''
    })
  },

  refreshStatus: async () => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const path = currentRepoPath
    const generation = repoOpenGeneration
    const seq = ++statusRequestSeq
    try {
      const status = await window.api.git.status(path)
      if (generation !== repoOpenGeneration || get().currentRepoPath !== path) return
      if (seq < statusAppliedSeq) return
      statusAppliedSeq = seq
      if (!sameRepoStatus(get().status, status)) set({ status })
      void refreshOpenDiff(set, get)
    } catch (err) {
      if (generation !== repoOpenGeneration || get().currentRepoPath !== path) return
      set({ error: describeError(err) })
    }
  },

  refreshBranches: async () => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const path = currentRepoPath
    const generation = repoOpenGeneration
    const request = ++refreshBranchesSeq
    const stale = (): boolean => request !== refreshBranchesSeq || generation !== repoOpenGeneration || get().currentRepoPath !== path
    try {
      const [branches, remote] = await Promise.all([
        window.api.git.branches(path),
        window.api.git.remoteBranches(path).catch(() => [] as string[])
      ])
      if (stale()) return
      set({ branches, remoteBranches: remoteBranchesToOffer(remote, branches.map((b) => b.name)) })
    } catch (err) {
      if (stale()) return
      set({ error: describeError(err) })
    }
  },

  refreshLog: async () => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const path = currentRepoPath
    const generation = repoOpenGeneration
    const request = ++refreshLogSeq
    const stale = (): boolean => request !== refreshLogSeq || generation !== repoOpenGeneration || get().currentRepoPath !== path
    try {
      // Keeps a deeper load (from focusing an old commit) instead of shrinking back.
      const limit = Math.max(GRAPH_LOG_LIMIT, get().log.length)
      const log = await window.api.git.graphLog(path, limit, get().logPath ?? undefined, get().logScope === 'all')
      if (stale()) return
      set({ log })
    } catch (err) {
      if (stale()) return
      set({ error: describeError(err) })
    }
  },

  refreshStashes: async () => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const path = currentRepoPath
    const generation = repoOpenGeneration
    const request = ++refreshStashesSeq
    const stale = (): boolean => request !== refreshStashesSeq || generation !== repoOpenGeneration || get().currentRepoPath !== path
    try {
      const stashes = await window.api.git.stashList(path)
      if (stale()) return
      set({ stashes })
    } catch (err) {
      if (stale()) return
      set({ error: describeError(err) })
    }
  },

  leaveView: (leave) => {
    // Asked once: from here on the view is free to go.
    const go = (): void => {
      const { leaveViewGuard, view, currentRepoPath } = get()
      set({ leaveViewGuard: null })
      // A repository that did not open left the user in the view, still with something to lose.
      const stayed = (): void => {
        const now = get()
        if (now.view === view && now.currentRepoPath === currentRepoPath && !now.leaveViewGuard) set({ leaveViewGuard })
      }
      void Promise.resolve(leave()).then(stayed, stayed)
    }
    if (!get().leaveViewGuard?.(go)) go()
  },

  setView: (view) => {
    if (get().leaveViewGuard && view !== get().view) {
      get().leaveView(() => get().setView(view))
      return
    }
    // The file timeline covers whatever view is under it.
    set({ view, fileInsight: null })
    if (view === 'stash') get().refreshStashes()
    // Files edited in another program show up now, not at the next poll tick
    // (the Stash view also gates its button on there being changes).
    if (view === 'changes' || view === 'stash') void get().refreshStatus()
  },

  selectFile: async (path: string, staged: boolean) => {
    const { currentRepoPath, status } = get()
    if (!currentRepoPath) return
    const repoPath = currentRepoPath
    const generation = repoOpenGeneration
    const request = ++selectFileSeq

    const entry = status?.entries.find((e) => e.path === path)
    const conflicted = entry ? isConflicted(entry) : false
    set({ selectedFile: { path, staged, conflicted }, diffText: '', conflictContent: null })

    const stillCurrent = (): boolean => {
      const selected = get().selectedFile
      return (
        request === selectFileSeq &&
        generation === repoOpenGeneration &&
        get().currentRepoPath === repoPath &&
        selected?.path === path &&
        selected.staged === staged
      )
    }

    try {
      if (conflicted) {
        // Missing when one side deleted the file: the resolver then offers whole sides.
        const content = (await readConflictedFile(repoPath, path)) ?? ''
        if (!stillCurrent()) return
        set({ conflictContent: content })
        return
      }

      const diffText = await readDiff(repoPath, path, staged, entry)
      if (!stillCurrent()) return
      set({ diffText })
    } catch (err) {
      if (!stillCurrent()) return
      set({ error: describeError(err) })
    }
  },

  clearSelectedFile: () => {
    set({ selectedFile: null, diffText: '', conflictContent: null })
  },

  stagePaths: async (paths: string[]) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    try {
      await window.api.git.stage(paths, currentRepoPath)
      await get().refreshStatus()
    } catch (err) {
      here.fail(err)
    }
  },

  unstagePaths: async (paths: string[]) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    try {
      await window.api.git.unstage(paths, currentRepoPath)
      await get().refreshStatus()
    } catch (err) {
      here.fail(err)
    }
  },

  discardPaths: async (paths: string[]) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    try {
      await window.api.git.discard(paths, currentRepoPath)
      here.set({ selectedFile: null, diffText: '' })
      await get().refreshStatus()
    } catch (err) {
      here.fail(err)
    }
  },

  ignorePatterns: async (patterns, paths, shouldStopTracking) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      const result = await window.api.git.addToGitIgnore(currentRepoPath, patterns)
      if (!result.success) throw new Error(result.message)
      if (shouldStopTracking && paths.length > 0) {
        const tracked = await window.api.git.stopTracking(currentRepoPath, paths)
        if (!tracked.success) throw new Error(tracked.message)
      }
      here.set({ selectedFile: null, diffText: '' })
      await get().refreshStatus()
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  resolveCaseCollision: async (keepPath, source) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.resolveCaseCollision(currentRepoPath, keepPath, source)
      here.set({ selectedFile: null, diffText: '' })
      await get().refreshStatus()
      return true
    } catch (err) {
      here.fail(err)
      return false
    } finally {
      here.done()
    }
  },

  publishRepository: async (input, api = window.api) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return null
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      const result = await api.github.publishRepository(currentRepoPath, input)
      here.set({ lastFetchedAt: Date.now() })
      return result
    } catch (err) {
      here.fail(err)
      return null
    } finally {
      // Also after a failed push: the repository and origin may already exist.
      await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog()])
      here.done()
    }
  },

  commitChanges: async (summary: string, description: string, expected?: CommitTarget, api = window.api) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    let committed = false
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      // Never commit onto a branch that would refuse the push: the commit
      // would be stranded locally, ahead of a remote it can never reach.
      // An approved commit asks git for the branch: the store's copy can lag
      // a checkout made in a terminal while the card waited.
      const block = await directPushBlock(expected ? await window.api.git.status(currentRepoPath) : get().status)
      if (block) {
        const { branch, rules } = block
        here.fail(new Error(getT().stores.protectedBranchBlocked(branch, rules.requiresPullRequest, (rules.requiredChecks ?? []).join(', '))))
        return false
      }

      await api.git.commit(summary, description, currentRepoPath, expected)
      committed = true
      here.set({ selectedFile: null, diffText: '' })
      await Promise.all([get().refreshStatus(), get().refreshLog()])

      if (useAppSettingsStore.getState().settings?.commitAndPush) {
        // Read from the repo committed to: the store's status is whichever
        // repo is open now, and the user may have switched during the commit.
        const status = await window.api.git.status(currentRepoPath)
        if (status.branch) {
          try {
            await api.git.push(currentRepoPath, status.branch, !status.upstream)
            here.set({ lastFetchedAt: Date.now() })
            await Promise.all([get().refreshStatus(), get().refreshBranches()])
          } catch (err) {
            if (isHistoryRewritten(err) && !here.left()) set({ forcePushPrompt: { branch: status.branch } })
            else here.fail(new Error(getT().stores.pushFailedAfterCommit(describeError(err))))
          }
        }
      }
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
    return committed
  },

  undoLastCommit: async (expectedHash?: string, api = window.api) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      if (expectedHash) await api.git.undoUnpublishedCommit(currentRepoPath, expectedHash)
      else await api.git.resetSoftHead(currentRepoPath)
      here.set({ selectedFile: null, diffText: '' })
      await Promise.all([get().refreshStatus(), get().refreshLog()])
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  amendCommit: async (summary?: string, description?: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.commitAmend(currentRepoPath, summary, description)
      here.set({ selectedFile: null, diffText: '' })
      await Promise.all([get().refreshStatus(), get().refreshLog()])
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  applyHunk: async (path, hunkIndex, action) => {
    const { currentRepoPath, selectedFile, isHunkBusy } = get()
    if (!currentRepoPath) return
    // hunkIndex refers to the diff the user is looking at. While a previous apply
    // is still refreshing, that diff is about to change — a second click would
    // resolve the index against the new diff and stage the wrong hunk.
    if (isHunkBusy) return
    const generation = repoOpenGeneration
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isHunkBusy: true })
    try {
      const stagedDiff = action === 'unstage'
      const diffText = await window.api.git.diff(path, currentRepoPath, stagedDiff)
      // hunkIndex points into the diff on screen. If the file changed on disk
      // since (editor save, background status poll does not refresh the diff),
      // the same index can name a different hunk — show the new diff instead
      // of applying something the user never saw.
      const shown = get()
      if (shown.selectedFile?.path === path && shown.selectedFile.staged === stagedDiff && shown.diffText !== diffText) {
        await get().selectFile(path, stagedDiff)
        throw new Error(getT().stores.fileChangedSinceDiff)
      }
      const parsed = parseFileDiff(diffText)
      if (!parsed) throw new Error(getT().stores.cannotReadHunks)
      // `git add -N`: the hunk is the whole file, which git has no copy of. It goes to the Trash.
      if (action === 'discard' && parsed.preamble.some((line) => line.startsWith('new file mode '))) {
        await get().discardPaths([path])
        return
      }
      const patch = extractHunkPatch(parsed, hunkIndex, action !== 'stage')
      if (!patch.trim()) throw new Error(getT().stores.invalidHunk)
      await window.api.git.applyPatch(currentRepoPath, patch, action !== 'discard', action !== 'stage')
      await get().refreshStatus()
      // Another file clicked, or another repo opened, meanwhile: keep that selection.
      if (generation !== repoOpenGeneration || get().currentRepoPath !== currentRepoPath || get().selectedFile?.path !== path) return
      const { staged, unstaged } = splitStatus(get().status)
      const stillUnstaged = unstaged.some((entry) => entry.path === path)
      const stillStaged = staged.some((entry) => entry.path === path)
      if (!stillUnstaged && !stillStaged) {
        set({ selectedFile: null, diffText: '' })
        return
      }
      const viewStaged =
        action === 'stage' ? !stillUnstaged && stillStaged : action === 'unstage' ? stillStaged : Boolean(selectedFile?.staged && stillStaged)
      await get().selectFile(path, viewStaged)
    } catch (err) {
      here.fail(err)
    } finally {
      set({ isHunkBusy: false })
    }
  },

  fetchRecentRepo: async (path: string) => {
    set({ isBusy: true, error: null })
    try {
      await window.api.git.fetch(path)
      const check = await checkRepoUpdate(path, false)
      set((state) => ({ recentRepoChecks: { ...state.recentRepoChecks, [path]: check } }))
      if (get().currentRepoPath === path) await get().refreshStatus()
    } catch (err) {
      set({ error: describeError(err) })
    } finally {
      set({ isBusy: false })
    }
  },

  pullRecentRepo: async (path: string) => {
    set({ isBusy: true, error: null })
    try {
      const result = await window.api.git.pull(path)
      // git prints "CONFLICT (content): …" to stdout, not stderr.
      if (result.exitCode !== 0 && !/conflict/i.test(`${result.stdout}\n${result.stderr}`)) {
        throw new Error(result.stderr.trim() || getT().stores.pullFailed)
      }
      const check = await checkRepoUpdate(path, false)
      set((state) => ({ recentRepoChecks: { ...state.recentRepoChecks, [path]: check } }))
      if (get().currentRepoPath === path) {
        await Promise.all([get().refreshStatus(), get().refreshLog()])
      }
    } catch (err) {
      set({ error: describeError(err) })
    } finally {
      set({ isBusy: false })
    }
  },

  toggleRepoSelection: (path: string) => {
    set((state) => ({
      selectedRepoPaths: state.selectedRepoPaths.includes(path)
        ? state.selectedRepoPaths.filter((p) => p !== path)
        : [...state.selectedRepoPaths, path]
    }))
  },

  selectAllUpdatableRepos: () => {
    const { recentRepos, recentRepoChecks } = get()
    set({
      selectedRepoPaths: recentRepos
        .map((r) => r.path)
        .filter((path) => isUpdatable(recentRepoChecks[path]))
    })
  },

  clearRepoSelection: () => set({ selectedRepoPaths: [] }),

  clearBatchResults: () => set({ batchUpdateResults: {} }),

  // Batch fast-forward. Each repo is independent: a failure or a skip is
  // recorded in batchUpdateResults and the rest keep going, so one offline
  // remote never aborts the run.
  updateSelectedRepos: async () => {
    const { selectedRepoPaths, recentRepoChecks } = get()
    const targets = selectedRepoPaths.filter((path) => isUpdatable(recentRepoChecks[path]))
    if (targets.length === 0) return

    set({ isBatchUpdating: true, isBusy: true, error: null, batchUpdateResults: {} })
    try {
      await runWithConcurrency(targets, async (path) => {
        let result: RepoUpdateResult
        try {
          result = await window.api.git.updateToDefaultBranch(path)
        } catch (err) {
          result = { outcome: 'failed', message: describeError(err), commitsPulled: 0 }
        }

        // updateToDefaultBranch already fetched, so re-check without another
        // network round-trip.
        const check = await checkRepoUpdate(path, false).catch((err) => failedCheck(err))

        set((state) => ({
          batchUpdateResults: { ...state.batchUpdateResults, [path]: result },
          recentRepoChecks: { ...state.recentRepoChecks, [path]: check },
          selectedRepoPaths: state.selectedRepoPaths.filter((p) => p !== path)
        }))

        if (get().currentRepoPath === path) {
          await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog()])
        }
      })
    } finally {
      set({ isBatchUpdating: false, isBusy: false })
    }
  },

  setLogPath: async (path) => {
    selectCommitSeq++
    set({ logPath: path, selectedCommit: null, commitDiffText: '' })
    await get().refreshLog()
  },

  setLogScope: async (scope) => {
    if (get().logScope === scope) return
    selectCommitSeq++
    set({ logScope: scope, selectedCommit: null, commitDiffText: '' })
    await get().refreshLog()
  },

  switchBranch: (name, options) => get().runCheckout(name, false, options),

  checkoutRemoteBranch: (remoteBranch, options) => get().runCheckout(remoteBranch, true, options),

  runCheckout: async (target, remote, options) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    // Another repository opened meanwhile: false, so no caller goes on in that one.
    const generation = repoOpenGeneration
    const left = (): boolean => generation !== repoOpenGeneration
    const from = get().status?.branch ?? 'HEAD'
    set({ isBusy: true, error: null, branchStashHint: null })
    try {
      const result = remote
        ? await window.api.git.checkoutRemoteBranch(target, currentRepoPath)
        : await window.api.git.switchBranch(target, currentRepoPath)
      if (left()) return false
      if (!result.switched && 'worktreePath' in result) {
        // From origin/x, git tried the local x — that is the branch held elsewhere.
        const branch = remote ? target.slice(target.indexOf('/') + 1) : target
        // Refreshed so the branch menu shows where the branch lives, and so we
        // know whether that folder still exists.
        await get().refreshBranches()
        if (left()) return false
        const missing = get().branches.find((b) => b.name === branch)?.worktreeMissing ?? false
        if (options?.interactive === false) {
          set({ error: describeWorktreeConflict(branch, result.worktreePath, missing) })
        } else {
          set({ worktreeBlocked: { target: branch, path: result.worktreePath, missing } })
        }
        return false
      }
      if (!result.switched) {
        if (options?.interactive === false) {
          set({ error: getT().stores.switchBlocked(target, result.blockingFiles.join(', ')) })
        } else {
          set({ switchBlocked: { from, target, remote, files: result.blockingFiles } })
        }
        return false
      }
      await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog(), get().refreshStashes()])
      if (left()) return false
      // A branch just created from origin/* can't have stashes of its own yet.
      if (!remote && get().stashes.some((stash) => stashBranchName(stash.message) === target)) {
        set({ branchStashHint: { repoPath: currentRepoPath, branch: target } })
      }
      if (result.leftBehind) set({ error: getT().stores.commitsLeftBehind(result.leftBehind) })
      return true
    } catch (err) {
      // A hook that fails after the checkout: git has switched all the same.
      await Promise.all([get().refreshStatus(), get().refreshBranches()])
      if (!left()) set({ error: describeError(err) })
      return false
    } finally {
      if (!left()) set({ isBusy: false })
    }
  },

  stashAndSwitch: async () => {
    const { switchBlocked, currentRepoPath } = get()
    if (!switchBlocked || !currentRepoPath) return
    const generation = repoOpenGeneration
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ switchBlocked: null, isBusy: true, error: null })
    try {
      // -u: untracked files can block a checkout just like tracked edits.
      await window.api.git.stashPush(currentRepoPath, getT().stores.leftChangesStash(switchBlocked.from))
      if (generation === repoOpenGeneration) set({ selectedFile: null, diffText: '' })
    } catch (err) {
      here.fail(err)
      return
    } finally {
      here.done()
    }
    if (generation !== repoOpenGeneration) return
    // Should the switch still fail, the changes are already safe in the stash.
    const switched = await get().runCheckout(switchBlocked.target, switchBlocked.remote, { interactive: false })
    if (!switched) await Promise.all([get().refreshStatus(), get().refreshStashes()])
  },

  cancelBlockedSwitch: () => set({ switchBlocked: null }),

  openWorktree: async (path) => {
    set({ worktreeBlocked: null })
    await leaveAndOpen(get, path)
  },

  pruneWorktreesAndSwitch: async (branch, options) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const generation = repoOpenGeneration
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ worktreeBlocked: null, isBusy: true, error: null })
    try {
      await window.api.git.pruneWorktrees(currentRepoPath)
      // prune keeps locked worktrees (a removable or network drive that is
      // just offline): say so, instead of a switch that would land right back
      // on the same dialog.
      const held = (await window.api.git.worktrees(currentRepoPath)).find((w) => w.branch === branch && w.locked)
      if (held) {
        here.fail(new Error(getT().stores.branchInLockedWorktree(branch, displayFolder(held.path))))
        return false
      }
    } catch (err) {
      here.fail(err)
      return false
    } finally {
      here.done()
    }
    if (generation !== repoOpenGeneration) return false
    return get().switchBranch(branch, options)
  },

  dismissWorktreeBlocked: () => set({ worktreeBlocked: null }),

  // Looked up again at click time: stash@{n} indexes shift whenever another
  // stash is pushed or dropped, so a ref captured at switch time can go stale.
  restoreBranchStash: async () => {
    const { branchStashHint, currentRepoPath } = get()
    set({ branchStashHint: null })
    if (!branchStashHint || branchStashHint.repoPath !== currentRepoPath) return
    await get().refreshStashes()
    const parked = get().stashes.find((stash) => stashBranchName(stash.message) === branchStashHint.branch)
    if (parked) await get().popStash(parked.ref, parked.hash)
  },

  dismissBranchStashHint: () => set({ branchStashHint: null }),

  createBranch: async (name: string, checkout: boolean, from?: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.createBranch(name, currentRepoPath, checkout, from)
      await get().refreshBranches()
      if (checkout) await Promise.all([get().refreshStatus(), get().refreshLog()])
    } catch (err) {
      await Promise.all([get().refreshStatus(), get().refreshBranches()])
      here.fail(err)
    } finally {
      here.done()
    }
  },

  mergeBranch: async (branchName: string, api = window.api) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      const result = await api.git.merge(branchName, currentRepoPath)
      await Promise.all([get().refreshStatus(), get().refreshLog()])
      const hasConflicts = await here.hasConflicts()
      if (result.exitCode !== 0 && !hasConflicts) {
        throw new Error(result.stderr.trim() || getT().stores.mergeFailed(branchName))
      }
      if (hasConflicts) {
        here.fail(new Error(getT().stores.mergeConflicts))
      }
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  revertCommit: async (hash: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      const result = await window.api.git.revertCommit(hash, currentRepoPath)
      await Promise.all([get().refreshStatus(), get().refreshLog()])
      const hasConflicts = await here.hasConflicts()
      if (hasConflicts) {
        if (!here.left()) get().setView('changes')
        here.fail(new Error(getT().stores.revertConflicts))
      } else if (result.exitCode !== 0) {
        throw new Error(result.stderr.trim() || getT().stores.revertFailed)
      }
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  integrateBaseIntoBranch: async (head: string, base: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const generation = repoOpenGeneration
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      // The merge must see what origin has now, not the last fetch.
      await window.api.git.fetch(currentRepoPath)
      here.set({ lastFetchedAt: Date.now() })
      await get().refreshBranches()
    } catch (err) {
      here.fail(err)
      return
    } finally {
      here.done()
    }
    // Another repository opened meanwhile: the merge must not land there.
    if (generation !== repoOpenGeneration) return
    if (get().status?.branch !== head) {
      // A switch blocked by local changes opens its dialog and reports false —
      // merging anyway would land origin/<base> on the wrong branch.
      const switched = get().branches.some((b) => b.name === head)
        ? await get().switchBranch(head)
        : await get().checkoutRemoteBranch(`origin/${head}`)
      if (!switched) return
    }
    await get().mergeBranch(`origin/${base}`)
    if (generation !== repoOpenGeneration) return
    // Conflicts (the usual reason to be here) are resolved in Alterações.
    get().setView('changes')
  },

  continueOperation: async (skip = false, api = window.api) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return null
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      const result = await api.git.continueOperation(currentRepoPath, skip)
      here.set({ selectedFile: null, diffText: '', conflictContent: null })
      await Promise.all([get().refreshStatus(), get().refreshLog(), get().refreshBranches()])
      return result
    } catch (err) {
      here.fail(err)
      return null
    } finally {
      here.done()
    }
  },

  abortMerge: async () => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.abortOperation(currentRepoPath)
      here.set({ selectedFile: null, diffText: '', conflictContent: null })
      await get().refreshStatus()
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  sync: async () => {
    const { currentRepoPath, status } = get()
    if (!currentRepoPath || !status) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      if (!status.upstream) {
        if (!status.branch) throw new Error(getT().stores.noBranchToPublish)
        await window.api.git.push(currentRepoPath, status.branch, true)
      } else if (status.behind > 0 && status.ahead > 0) {
        // Diverged (e.g. remote bot commit + local work): push integrates via rebase.
        await window.api.git.push(currentRepoPath, status.branch ?? '', false)
        // Uncommitted changes put aside for the rebase can conflict on their way back.
        await get().refreshStatus()
        if (await here.hasConflicts()) here.fail(new Error(getT().stores.pullConflicts))
      } else if (status.behind > 0) {
        const result = await window.api.git.pull(currentRepoPath)
        await get().refreshStatus()
        const hasConflicts = await here.hasConflicts()
        if (result.exitCode !== 0 && !hasConflicts) {
          throw new Error(result.stderr.trim() || getT().stores.pullFailed)
        }
        if (hasConflicts) {
          here.fail(new Error(getT().stores.pullConflicts))
        }
      } else if (status.ahead > 0) {
        await window.api.git.push(currentRepoPath, status.branch ?? '', false)
      } else {
        await window.api.git.fetch(currentRepoPath)
      }
      // Every branch above talked to the remote (push fetches first).
      here.set({ lastFetchedAt: Date.now() })
      await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog()])
    } catch (err) {
      if (isHistoryRewritten(err) && status.branch && !here.left()) set({ forcePushPrompt: { branch: status.branch } })
      else here.fail(err)
    } finally {
      here.done()
    }
  },

  // Returns false when git refused because the branch has unmerged commits, so
  // the caller can offer the forced delete instead of just showing an error.
  deleteBranch: async (name: string, force: boolean) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return true
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.deleteBranch(name, currentRepoPath, force)
      await get().refreshBranches()
      return true
    } catch (err) {
      const message = describeError(err)
      if (!force && !here.left() && /not fully merged/i.test(message)) return false
      here.fail(err)
      return true
    } finally {
      here.done()
    }
  },

  deleteCheckedBranch: async (name: string, expectedTip: string, remoteTip: string | null, merged = false) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      // Local first: its tip guard confirms the branch is still what the dialog checked.
      await window.api.git.deleteCheckedBranch(currentRepoPath, name, expectedTip, merged)
      if (remoteTip) await window.api.git.deleteRemoteBranch(name, currentRepoPath, remoteTip)
      return true
    } catch (err) {
      here.fail(err)
      return false
    } finally {
      await get().refreshBranches()
      here.done()
    }
  },

  renameBranch: async (oldName: string, newName: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.renameBranch(oldName, newName, currentRepoPath)
      await Promise.all([get().refreshStatus(), get().refreshBranches()])
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  forcePush: async () => {
    // The branch the dialog named, not whichever is checked out by now.
    const { currentRepoPath, forcePushPrompt } = get()
    if (!currentRepoPath || !forcePushPrompt) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null, forcePushPrompt: null })
    try {
      await window.api.git.forcePush(currentRepoPath, forcePushPrompt.branch)
      here.set({ lastFetchedAt: Date.now() })
      await Promise.all([get().refreshStatus(), get().refreshBranches(), get().refreshLog()])
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  dismissForcePush: () => set({ forcePushPrompt: null }),

  pushStash: async (message: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.stashPush(currentRepoPath, message)
      here.set({ selectedFile: null, diffText: '' })
      await Promise.all([get().refreshStatus(), get().refreshStashes()])
      return true
    } catch (err) {
      here.fail(err)
      return false
    } finally {
      here.done()
    }
  },

  applyStash: async (ref: string, hash?: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.stashApply(currentRepoPath, ref, hash)
      await get().refreshStatus()
    } catch (err) {
      // It may have stopped on conflicts, which are now in the files.
      await get().refreshStatus()
      here.fail(err)
    } finally {
      here.done()
    }
  },

  popStash: async (ref: string, hash?: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.stashPop(currentRepoPath, ref, hash)
      await Promise.all([get().refreshStatus(), get().refreshStashes()])
    } catch (err) {
      // It may have stopped on conflicts, which are now in the files.
      await get().refreshStatus()
      here.fail(err)
    } finally {
      here.done()
    }
  },

  dropStash: async (ref: string, hash?: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.stashDrop(currentRepoPath, ref, hash)
      await get().refreshStashes()
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  resolveConflict: async (path: string, content: string, expected: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      if (((await readConflictedFile(currentRepoPath, path)) ?? '') !== expected) {
        if (!here.left() && get().selectedFile?.path === path) await get().selectFile(path, false)
        throw new Error(getT().stores.fileChangedSinceDiff)
      }
      // Resolved in another program: only to be marked, whatever encoding it is in.
      if (content !== expected) await window.api.fs.writeRepoFile(currentRepoPath, path, content)
      await window.api.git.stage([path], currentRepoPath)
      // Status first: clearing the selection while the list still shows the
      // file as conflicted let the auto-select re-open it with its new content.
      await get().refreshStatus()
      here.set({ selectedFile: null, conflictContent: null })
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  resolveConflictWithSide: async (path: string, side: ConflictSide) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.resolveConflictWithSide(currentRepoPath, path, side)
      await get().refreshStatus()
      here.set({ selectedFile: null, conflictContent: null })
    } catch (err) {
      here.fail(err)
    } finally {
      here.done()
    }
  },

  selectCommit: async (hash: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return
    const path = currentRepoPath
    const generation = repoOpenGeneration
    const request = ++selectCommitSeq
    try {
      const files = await window.api.git.commitFiles(hash, path)
      if (request !== selectCommitSeq || generation !== repoOpenGeneration || get().currentRepoPath !== path) return
      set({ selectedCommit: { hash, files, selectedPath: null }, commitDiffText: '' })
      // Open straight on the first file, as a PR does, instead of an empty
      // pane asking for a click. With a file filter active, that file.
      const logPath = get().logPath
      const first = files.find((f) => logPath && f.path === logPath) ?? files[0]
      if (first) void get().selectCommitFile(first.path)
    } catch (err) {
      if (request !== selectCommitSeq || generation !== repoOpenGeneration || get().currentRepoPath !== path) return
      set({ error: describeError(err) })
    }
  },

  clearSelectedCommit: () => {
    // A commitFiles still in flight must not bring the cleared commit back.
    selectCommitSeq++
    set({ selectedCommit: null, commitDiffText: '' })
  },

  selectCommitFile: async (path: string) => {
    const { currentRepoPath, selectedCommit } = get()
    if (!currentRepoPath || !selectedCommit) return
    const repoPath = currentRepoPath
    const generation = repoOpenGeneration
    const commitHash = selectedCommit.hash
    const request = ++selectCommitFileSeq
    set({ selectedCommit: { ...selectedCommit, selectedPath: path }, commitDiffText: '' })
    try {
      const commitDiffText = diffToShow(await window.api.git.commitDiff(commitHash, path, repoPath))
      if (request !== selectCommitFileSeq || generation !== repoOpenGeneration || get().currentRepoPath !== repoPath) return
      const current = get().selectedCommit
      if (!current || current.hash !== commitHash) return
      set({ selectedCommit: { ...current, selectedPath: path }, commitDiffText })
    } catch (err) {
      if (request !== selectCommitFileSeq || generation !== repoOpenGeneration || get().currentRepoPath !== repoPath) return
      set({ error: describeError(err) })
    }
  },

  focusCommitInHistory: async (hash: string) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const path = currentRepoPath
    const generation = repoOpenGeneration
    // A file filter shows one branch's commits only; the graph needs them all.
    const hadFilter = get().logPath !== null
    // Writes the log like refreshLog does, so it takes a turn in the same sequence;
    // with the commit already there it writes nothing, and a refresh under way must land.
    const request = hadFilter || !get().log.some((c) => c.hash === hash) ? ++refreshLogSeq : refreshLogSeq
    const stale = (): boolean => request !== refreshLogSeq || generation !== repoOpenGeneration || get().currentRepoPath !== path
    if (hadFilter) set({ logPath: null })
    const allBranches = get().logScope === 'all'
    if (hadFilter || !get().log.some((c) => c.hash === hash)) {
      const log = await window.api.git.graphLog(path, GRAPH_LOG_LIMIT, undefined, allBranches)
      if (stale()) return false
      set({ log })
    }
    if (!get().log.some((c) => c.hash === hash)) {
      const deep = await window.api.git.graphLog(path, GRAPH_LOG_DEEP_LIMIT, undefined, allBranches)
      if (stale()) return false
      set({ log: deep })
    }
    // Not on the checked-out branch: widen History to every branch to show it.
    if (!get().log.some((c) => c.hash === hash) && !allBranches) {
      const everywhere = await window.api.git.graphLog(path, GRAPH_LOG_DEEP_LIMIT, undefined, true)
      if (stale()) return false
      if (everywhere.some((c) => c.hash === hash)) set({ log: everywhere, logScope: 'all' })
    }
    if (!get().log.some((c) => c.hash === hash)) return false
    let selecting: Promise<void> | undefined
    get().leaveView(() => {
      set({ view: 'history', historyFocus: { hash, nonce: ++historyFocusNonce } })
      selecting = get().selectCommit(hash)
    })
    await selecting
    return true
  },

  openFileInsight: (path, line) => set({ fileInsight: { path, line, nonce: ++historyFocusNonce } }),
  closeFileInsight: () => set({ fileInsight: null }),
  setRebasePlannerOpen: (open) => set({ rebasePlannerOpen: open }),

  createTag: async (name, ref, message) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.createTag(currentRepoPath, name, ref, message)
      await get().refreshLog()
      return true
    } catch (err) {
      here.fail(err)
      return false
    } finally {
      here.done()
    }
  },

  pushTag: async (name) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return false
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      await window.api.git.pushTag(currentRepoPath, name)
      await get().refreshLog()
      return true
    } catch (err) {
      here.fail(err)
      return false
    } finally {
      here.done()
    }
  },

  runLocalRebase: async (steps, expectedHead, api = window.api) => {
    const { currentRepoPath } = get()
    if (!currentRepoPath) return null
    const here = inOpenRepo(set, get, currentRepoPath)
    set({ isBusy: true, error: null })
    try {
      const result = await api.git.runLocalRebase(currentRepoPath, steps, expectedHead)
      if (!here.left()) selectCommitSeq++
      here.set({ selectedCommit: null, commitDiffText: '' })
      await Promise.all([get().refreshStatus(), get().refreshLog()])
      return result.commitCount
    } catch (err) {
      await Promise.all([get().refreshStatus(), get().refreshLog()])
      here.fail(err)
      return null
    } finally {
      here.done()
    }
  },

  clearError: () => set({ error: null }),
  setError: (message: string | null) => set({ error: message })
}))

export function splitStatus(status: RepoStatus | null): {
  staged: StatusEntry[]
  unstaged: StatusEntry[]
  conflicted: StatusEntry[]
} {
  if (!status) return { staged: [], unstaged: [], conflicted: [] }
  const staged: StatusEntry[] = []
  const unstaged: StatusEntry[] = []
  const conflicted: StatusEntry[] = []

  for (const entry of status.entries) {
    if (isConflicted(entry)) {
      conflicted.push(entry)
      continue
    }
    const isUntracked = entry.index === '?' && entry.worktree === '?'
    if (isUntracked) {
      unstaged.push(entry)
      continue
    }
    if (entry.index !== ' ') staged.push(entry)
    if (entry.worktree !== ' ') unstaged.push(entry)
  }

  return { staged, unstaged, conflicted }
}
