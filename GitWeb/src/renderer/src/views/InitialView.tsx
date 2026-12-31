import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import CreateRepositoryDialog from '../components/CreateRepositoryDialog'
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowDownToLine,
  ArrowRight,
  ArrowUp,
  Check,
  CloudDownload,
  Folder,
  FolderInput,
  GitBranch,
  Pencil,
  CloudOff,
  Server,
  DownloadCloud,
  FolderOpen,
  FolderPlus,
  Loader2,
  Search,
  Trash2,
  X,
  type LucideIcon
} from 'lucide-react'
import Github from '../components/icons/Github'
import { useRepoStore } from '../store/repoStore'
import { useGithubAuthStore } from '../store/githubAuthStore'
import GithubLoginModal from '../components/GithubLoginModal'
import RepoPickerModal from '../components/RepoPickerModal'
import CloneModal from '../components/CloneModal'
import ConfirmDialog from '../components/ConfirmDialog'
import RepoGroupSection, { REPO_DRAG_TYPE } from '../components/RepoGroupSection'
import SegmentThumb from '../components/SegmentThumb'
import { groupByOwner, isGitHubOwner, loadCollapsedOwners, loadRepoGrouping, remoteOwner, saveCollapsedOwners, saveRepoGrouping, type RepoGrouping } from '../lib/repoOwners'
import { runWithConcurrency } from '../lib/recentRepoScan'
import { useClickOutside } from '../lib/useClickOutside'
import { useDragAutoScroll } from '../lib/useDragAutoScroll'
import type {
  RecentRepository,
  RepoGroup,
  RepoUpdateResult,
  RepoUpdateStatus
} from '../../../shared/git'
import type { Messages } from '../../../shared/i18n'
import { useLocale, useT } from '../lib/i18n'
import { relativeTime } from '../lib/relativeTime'
import RepoLane from '../components/RepoLane'
import HoverGlass from '../components/HoverGlass'
import ProgressBar from '../components/ProgressBar'

type InitialMessages = Messages['initial']

/** Local re-check of the recent repos (no network) while the start screen is visible. */
const RECENT_LOCAL_INTERVAL_MS = 4000
/** How often that re-check also fetches, so "behind" counts follow the remote. */
const RECENT_FETCH_INTERVAL_MS = 5 * 60 * 1000
/**
 * The local re-check while the window is open but not in focus: nobody is
 * looking closely, and focusing it re-checks at once. Every 4 s for hours was
 * ~2 s of `git status` work out of every 4 with 30 repositories.
 */
const RECENT_BACKGROUND_INTERVAL_MS = 60 * 1000

function FetchCheckBadge({ check }: { check?: RepoUpdateStatus }): JSX.Element | null {
  if (!check) return null
  if (check.refreshing) return <Loader2 size={14} className="shrink-0 animate-spin text-tertiary-text" />
  switch (check.state) {
    case 'checking':
      return <Loader2 size={14} className="shrink-0 animate-spin text-tertiary-text" />
    case 'upToDate':
      return <Check size={14} className="shrink-0 text-success-green" />
    case 'behind':
      return <CloudDownload size={14} className="shrink-0 text-attention-orange" />
    case 'diverged':
      return <AlertTriangle size={14} className="shrink-0 text-attention-orange" />
    case 'noRemote':
    case 'noDefaultBranch':
      return <CloudOff size={14} className="shrink-0 text-tertiary-text" />
    case 'failed':
      return <AlertTriangle size={14} className="shrink-0 text-danger-red" />
    default:
      return null
  }
}

type RepoState = 'behind' | 'diverged' | 'changes' | 'failed' | 'ok'

/** What a repository is waiting for: the summary counts these, and pressing one points out its repositories. */
function repoStates(check?: RepoUpdateStatus): RepoState[] {
  if (!check) return []
  const states: RepoState[] = []
  if (check.state === 'behind' || check.state === 'diverged' || check.state === 'failed') states.push(check.state)
  if (check.state !== 'checking' && check.localChanges > 0) states.push('changes')
  else if (check.state === 'upToDate') states.push('ok')
  return states
}

/** The light on a highlighted repository's pane: the first thing it is waiting for. */
function repoTone(check?: RepoUpdateStatus): RepoState | 'idle' {
  const first = repoStates(check)[0]
  if (check && check.ahead > 0 && (!first || first === 'ok')) return 'changes'
  return first ?? 'idle'
}

interface StatusChip {
  icon: LucideIcon
  value: string
  /** Full sentence, shown on hover and to screen readers. */
  title: string
  tone: string
}

/**
 * Per-repo status as icon + number only. Words here repeat on every card and
 * are what made the list bulky; the meaning lives in the tooltip, and the
 * badge at the end of the row already carries the overall state.
 */
function repoStatusChips(t: InitialMessages, check: RepoUpdateStatus): StatusChip[] {
  const chips: StatusChip[] = []
  const def = check.defaultBranch ?? ''
  // Plural forms are whole words — suffix concatenation produced "alteraçãoões".
  const commits = t.commits

  if (check.state === 'diverged') {
    chips.push({
      icon: GitBranch,
      value: `↑${check.localDefaultAhead} ↓${check.localDefaultBehind}`,
      title: t.chipDiverged(def, commits(check.localDefaultAhead), commits(check.localDefaultBehind)),
      tone: 'text-warning-amber'
    })
  } else if (check.state === 'behind') {
    chips.push({
      icon: ArrowDown,
      value: String(check.behindDefault),
      title: t.chipBehind(commits(check.behindDefault), def),
      tone: 'text-attention-orange'
    })
    // On another branch the headline number is not what a pull would fix, so
    // the local default branch gets its own chip.
    if (check.branch !== def && check.hasLocalDefault && check.localDefaultBehind > 0) {
      chips.push({
        icon: GitBranch,
        value: String(check.localDefaultBehind),
        title: t.chipLocalDefaultBehind(def, commits(check.localDefaultBehind)),
        tone: 'text-attention-orange'
      })
    } else if (!check.hasLocalDefault) {
      // No local default branch means no checkbox and no batch update for this
      // card. Without this chip the row shows a warning it offers no way to act
      // on, and the reason is only visible by hovering the badge.
      chips.push({
        icon: GitBranch,
        value: t.chipNoLocalDefault(def),
        title: t.chipNoLocalDefaultTitle(def),
        tone: 'text-attention-orange'
      })
    }
  }

  if (check.ahead > 0) {
    chips.push({
      icon: ArrowUp,
      value: String(check.ahead),
      title: t.chipAhead(commits(check.ahead)),
      tone: 'text-command-blue'
    })
  }
  if (check.localChanges > 0) {
    chips.push({
      icon: Pencil,
      value: String(check.localChanges),
      title: t.chipLocalChanges(check.localChanges),
      tone: 'text-secondary-text'
    })
  }

  return chips
}


function outcomeClass(outcome: RepoUpdateResult['outcome']): string {
  if (outcome === 'updated' || outcome === 'alreadyUpToDate') return 'text-success-green'
  if (outcome === 'failed') return 'text-danger-red'
  return 'text-attention-orange'
}

function summarizeBatch(t: InitialMessages, results: Record<string, RepoUpdateResult>): string | null {
  const all = Object.values(results)
  if (all.length === 0) return null

  const updated = all.filter((r) => r.outcome === 'updated').length
  const commits = all.reduce((sum, r) => sum + r.commitsPulled, 0)
  const skipped = all.filter((r) => r.outcome.startsWith('skipped')).length
  const failed = all.filter((r) => r.outcome === 'failed').length
  const alreadyOk = all.filter((r) => r.outcome === 'alreadyUpToDate').length

  const parts: string[] = []
  if (updated > 0) parts.push(t.batchUpdated(updated, commits))
  if (alreadyOk > 0) parts.push(t.batchAlreadyOk(alreadyOk))
  if (skipped > 0) parts.push(t.batchSkipped(skipped))
  if (failed > 0) parts.push(t.batchFailed(failed))
  return parts.join(' · ')
}

/** Keyboard/click path to the same thing dragging a card does. */
function MoveToGroupMenu({
  groups,
  currentGroupId,
  onSelect,
  onClose
}: {
  groups: RepoGroup[]
  currentGroupId: string | null
  onSelect: (groupId: string | null) => void
  onClose: () => void
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const t = useT().initial
  useClickOutside(ref, onClose)

  const options: { id: string | null; name: string }[] = [
    { id: null, name: t.noFolder },
    ...groups.map((g) => ({ id: g.id as string | null, name: g.name }))
  ]

  return (
    <div
      ref={ref}
      className="absolute right-2 top-10 z-20 min-w-44 rounded-md border border-default-border bg-obsidian-panel p-1 shadow-floating"
      role="menu"
      tabIndex={-1}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      {options.map((option) => (
        <button
          key={option.id ?? 'none'}
          type="button"
          role="menuitem"
          disabled={option.id === currentGroupId}
          onClick={() => onSelect(option.id)}
          className="flex w-full items-center gap-2 rounded-sm px-2.5 py-[7px] text-left text-body text-primary-text transition-colors duration-75 hover:bg-hover-overlay disabled:text-tertiary-text disabled:hover:bg-transparent"
        >
          <Folder size={13} className="shrink-0 text-tertiary-text" aria-hidden />
          <span className="truncate">{option.name}</span>
          {option.id === currentGroupId && <Check size={12} className="ml-auto shrink-0 text-tertiary-text" />}
        </button>
      ))}
      {groups.length === 0 && (
        <p className="px-2.5 py-1.5 text-caption text-tertiary-text">{t.createFolderFirst}</p>
      )}
    </div>
  )
}

/** `git remote get-url` is a short local process: a few at a time, not one per repository at once. */
const OWNER_READ_CONCURRENCY = 4
/** Owners read within this long after the first answer go on screen together, so the groups don't reshuffle one by one. */
const OWNER_FLUSH_MS = 250

function InitialView(): JSX.Element {
  const recentRepos = useRepoStore((s) => s.recentRepos)
  const recentRepoChecks = useRepoStore((s) => s.recentRepoChecks)
  const selectedRepoPaths = useRepoStore((s) => s.selectedRepoPaths)
  const batchUpdateResults = useRepoStore((s) => s.batchUpdateResults)
  const isBatchUpdating = useRepoStore((s) => s.isBatchUpdating)
  const toggleRepoSelection = useRepoStore((s) => s.toggleRepoSelection)
  const selectAllUpdatableRepos = useRepoStore((s) => s.selectAllUpdatableRepos)
  const clearRepoSelection = useRepoStore((s) => s.clearRepoSelection)
  const clearBatchResults = useRepoStore((s) => s.clearBatchResults)
  const repoGroups = useRepoStore((s) => s.repoGroups)
  const createRepoGroup = useRepoStore((s) => s.createRepoGroup)
  const renameRepoGroup = useRepoStore((s) => s.renameRepoGroup)
  const deleteRepoGroup = useRepoStore((s) => s.deleteRepoGroup)
  const moveRepoToGroup = useRepoStore((s) => s.moveRepoToGroup)
  const toggleRepoGroupCollapsed = useRepoStore((s) => s.toggleRepoGroupCollapsed)
  const updateSelectedRepos = useRepoStore((s) => s.updateSelectedRepos)
  const isBusy = useRepoStore((s) => s.isBusy)
  const error = useRepoStore((s) => s.error)
  const loadRecentRepos = useRepoStore((s) => s.loadRecentRepos)
  const openRepository = useRepoStore((s) => s.openRepository)
  const createRepository = useRepoStore((s) => s.createRepository)
  const addRecentRepositories = useRepoStore((s) => s.addRecentRepositories)
  const removeRecentRepo = useRepoStore((s) => s.removeRecentRepo)
  const fetchRecentRepo = useRepoStore((s) => s.fetchRecentRepo)
  const pullRecentRepo = useRepoStore((s) => s.pullRecentRepo)
  const clearError = useRepoStore((s) => s.clearError)
  const setError = useRepoStore((s) => s.setError)
  const messages = useT()
  const t = messages.initial
  const locale = useLocale()

  // Single source of truth for "is the user signed in to GitHub" — shared
  // with CloneModal's GitHub tab, so cloning reflects an existing login
  // instead of re-asking to "Continuar com GitHub".
  const user = useGithubAuthStore((s) => s.user)
  const loadCurrentUser = useGithubAuthStore((s) => s.loadCurrentUser)

  const [showClone, setShowClone] = useState(false)
  const [accountChecked, setAccountChecked] = useState(false)
  const [loginModalOpen, setLoginModalOpen] = useState(false)
  const [isScanningFolder, setIsScanningFolder] = useState(false)
  const [foundRepoPaths, setFoundRepoPaths] = useState<string[] | null>(null)
  const [pullTarget, setPullTarget] = useState<{ path: string; name: string } | null>(null)
  /** Group just created by "Nova pasta", so its header opens in edit mode. */
  const [newGroupId, setNewGroupId] = useState<string | null>(null)
  const [groupToDelete, setGroupToDelete] = useState<RepoGroup | null>(null)
  const [moveTarget, setMoveTarget] = useState<string | null>(null)
  const [draggingPath, setDraggingPath] = useState<string | null>(null)
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState(false)
  const [grouping, setGrouping] = useState<RepoGrouping>(loadRepoGrouping)
  // Owner of each repository's origin, read once per path while this screen is open, for the automatic grouping.
  const [owners, setOwners] = useState<Record<string, string | null>>({})
  const [collapsedOwners, setCollapsedOwners] = useState<Set<string>>(loadCollapsedOwners)

  // The page itself is the scroll container; without this a card at the bottom
  // cannot be dragged to a folder scrolled off the top.
  const scrollRef = useRef<HTMLElement>(null)
  useDragAutoScroll(scrollRef, draggingPath !== null)

  useEffect(() => {
    loadRecentRepos()
  }, [loadRecentRepos])

  // Each path is asked once while its folder is there (and again once a missing one is back). Answers go on
  // screen in batches: together for a local list, a few at a time when one is slow (a network drive). Switching
  // modes or adding a repository does not throw away what was read.
  const ownersAsked = useRef(new Set<string>())
  // A folder git could not read is asked again when the window comes back (a drive mounted meanwhile).
  const ownersFailed = useRef(false)
  const [ownersRetry, setOwnersRetry] = useState(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (grouping !== 'auto') return
    const askKey = (repo: (typeof recentRepos)[number]): string => (repo.missing ? `${repo.path}\0missing` : repo.path)
    const fresh = recentRepos.filter((r) => !ownersAsked.current.has(askKey(r)))
    if (fresh.length === 0) return
    for (const repo of fresh) ownersAsked.current.add(askKey(repo))
    let batch: Record<string, string | null> = {}
    let timer: number | undefined
    const flush = (): void => {
      window.clearTimeout(timer)
      timer = undefined
      const answers = batch
      batch = {}
      if (mounted.current && Object.keys(answers).length > 0) setOwners((known) => ({ ...known, ...answers }))
    }
    void runWithConcurrency(
      fresh,
      async (repo) => {
        // A folder that is gone has no remote to read; it is read once it is back.
        const owner = repo.missing
          ? null
          : await window.api.git.remoteUrl(repo.path, 'origin', true).then(remoteOwner, () => {
              // A folder git could not read (a drive not mounted yet) is not "no remote": asked again on the next focus.
              ownersAsked.current.delete(askKey(repo))
              ownersFailed.current = true
              return null
            })
        batch[repo.path] = owner
        timer ??= window.setTimeout(flush, OWNER_FLUSH_MS)
      },
      OWNER_READ_CONCURRENCY
    ).then(flush)
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- ownersRetry is the trigger: the window came back with a folder that could not be read
  }, [grouping, recentRepos, ownersRetry])
  const ownerGroups = useMemo(() => (grouping === 'auto' ? groupByOwner(recentRepos, owners) : []), [grouping, recentRepos, owners])
  const ownersPending = useMemo(() => (grouping === 'auto' ? recentRepos.filter((r) => owners[r.path] === undefined) : []), [grouping, recentRepos, owners])

  // Keep the bench honest while it sits open: files edited in another program,
  // a commit from the terminal, a pull in another tool. Local state (git status
  // and the counts against the remote refs already on disk) is re-read the
  // moment the window comes back and every few seconds while it is visible;
  // the network is touched only every few minutes.
  const refreshRecentRepoChecks = useRepoStore((s) => s.refreshRecentRepoChecks)
  useEffect(() => {
    let lastFetch = Date.now()
    let lastCheck = Date.now()
    // Each check costs a few git processes per repository: with dozens of them,
    // the timer rests ten times what the last pass took.
    let restUntil = 0
    function tick(event?: Event): void {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      const fetch = now - lastFetch >= RECENT_FETCH_INTERVAL_MS
      if (!event && !fetch && (now < restUntil || (!document.hasFocus() && now - lastCheck < RECENT_BACKGROUND_INTERVAL_MS))) return
      if (fetch) lastFetch = now
      lastCheck = now
      void refreshRecentRepoChecks({ fetch }).then(() => {
        const done = Date.now()
        // A pass that fetched measures the network, not the work here.
        if (!fetch) restUntil = Math.max(restUntil, done + Math.min(10 * (done - now), RECENT_BACKGROUND_INTERVAL_MS))
      })
      if (event && ownersFailed.current) {
        ownersFailed.current = false
        setOwnersRetry((n) => n + 1)
      }
    }
    const interval = window.setInterval(() => tick(), RECENT_LOCAL_INTERVAL_MS)
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [refreshRecentRepoChecks])

  useEffect(() => {
    void loadCurrentUser('github.com').finally(() => setAccountChecked(true))
  }, [loadCurrentUser])

  // Tri-state (null while the initial check is in flight) avoids a flash of
  // the "Entrar com GitHub" tile for the common case where the user is
  // already signed in.
  const hasGithubAccount = accountChecked ? Boolean(user) : null

  // A check still waiting on its fetch may be stale — only offer what was just measured.
  const canUpdate = (path: string): boolean =>
    Boolean(recentRepoChecks[path]?.canFastForward && !recentRepoChecks[path]?.refreshing)
  const updatablePaths = recentRepos.map((r) => r.path).filter(canUpdate)
  const selectedCount = selectedRepoPaths.filter(canUpdate).length
  const allUpdatableSelected = updatablePaths.length > 0 && selectedCount === updatablePaths.length
  const batchSummary = summarizeBatch(t, batchUpdateResults)

  const reposByGroup = new Map<string, RecentRepository[]>()
  const ungrouped: RecentRepository[] = []
  for (const repo of recentRepos) {
    if (repo.groupId === null) ungrouped.push(repo)
    else {
      const bucket = reposByGroup.get(repo.groupId)
      if (bucket) bucket.push(repo)
      else reposByGroup.set(repo.groupId, [repo])
    }
  }

  async function handleCreateGroup(): Promise<void> {
    const before = new Set(useRepoStore.getState().repoGroups.map((g) => g.id))
    await createRepoGroup(t.newFolder)
    // The id is minted in main, so the only way to know which one to focus is
    // to diff against the ids we had before the call.
    const created = useRepoStore.getState().repoGroups.find((g) => !before.has(g.id))
    setNewGroupId(created?.id ?? null)
  }

  async function handleOpen(): Promise<void> {
    const path = await window.api.dialogs.openDirectory()
    if (!path) return

    try {
      const root = await window.api.git.repositoryRoot(path)
      // Another repository was opened meanwhile: that one stays.
      if (!mounted.current) return
      if (root) {
        await openRepository(path)
        return
      }

      setIsScanningFolder(true)
      const found = await window.api.git.scanForRepositories(path)
      if (!mounted.current) return
      if (found.length === 0) {
        setError(t.noRepoFound(path))
      } else if (found.length === 1) {
        await openRepository(found[0])
      } else {
        setFoundRepoPaths(found)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsScanningFolder(false)
    }
  }

  async function handleConfirmRepoPicker(selectedPaths: string[]): Promise<void> {
    setFoundRepoPaths(null)
    await addRecentRepositories(selectedPaths)
  }

  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const matches = (repo: RecentRepository): boolean =>
    !needle ||
    repo.name.toLowerCase().includes(needle) ||
    repo.path.toLowerCase().includes(needle) ||
    (recentRepoChecks[repo.path]?.branch ?? '').toLowerCase().includes(needle)
  const filtered = needle ? recentRepos.filter(matches) : []

  // One line that says how the whole bench is doing, before any row is read.
  const summary = (() => {
    const counts: Record<RepoState, number> = { behind: 0, diverged: 0, changes: 0, failed: 0, ok: 0 }
    let checking = false
    // A row that only has its local answer counts half: the remote one is still coming.
    let progress = 0
    let total = 0
    for (const repo of recentRepos) {
      if (repo.missing) continue
      total++
      const check = recentRepoChecks[repo.path]
      if (!check || check.state === 'checking' || check.refreshing) checking = true
      if (!check || check.state === 'checking') continue
      progress += check.refreshing ? 0.5 : 1
      for (const state of repoStates(check)) counts[state]++
    }
    return { counts, checking, progress, total }
  })()
  const [pressedState, setPressedState] = useState<RepoState | null>(null)
  // The last one of a kind can be solved while it is pressed.
  const pointedState = pressedState !== null && summary.counts[pressedState] > 0 ? pressedState : null

  // When the check ends the bar stays a moment, full and green, then fades out.
  const [scanFinishing, setScanFinishing] = useState(false)
  const [wasChecking, setWasChecking] = useState(summary.checking)
  if (wasChecking !== summary.checking) {
    setWasChecking(summary.checking)
    setScanFinishing(!summary.checking)
  }
  useEffect(() => {
    if (!scanFinishing) return
    const timer = setTimeout(() => setScanFinishing(false), 1000)
    return () => clearTimeout(timer)
  }, [scanFinishing])

  function renderRepoCard(repo: RecentRepository, index: number): JSX.Element {
    const check = repo.missing ? undefined : recentRepoChecks[repo.path]
    const result = batchUpdateResults[repo.path]
    const selectable = Boolean(check?.canFastForward && !check.refreshing)
    const chips = check && check.state !== 'checking' ? repoStatusChips(t, check) : []
    const laneTitle = chips.length > 0 ? chips.map((c) => c.title).join('\n') : check?.message
    const lastCommit = check?.lastCommit ?? null
    const note = check?.state === 'failed' ? check.message : lastCommit?.subject

    return (
      // The row click is a pointer convenience only: keyboard users open the
      // repo through the button inside it, which stays the accessible target.
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
      <li
        key={repo.path}
        // Only the user's own folders take a dragged repository.
        draggable={grouping === 'manual'}
        onDragStart={(e) => {
          e.dataTransfer.setData(REPO_DRAG_TYPE, repo.path)
          e.dataTransfer.effectAllowed = 'move'
          setDraggingPath(repo.path)
        }}
        onDragEnd={() => setDraggingPath(null)}
        // The whole row reads as one target (it highlights on hover), so a click
        // anywhere on it opens the repo — except on its own controls and menu.
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input, a, [role="menu"]')) return
          if (!isBusy && !repo.missing) openRepository(repo.path)
        }}
        style={{ animationDelay: `${Math.min(index, 12) * 28}ms` }}
        data-glass
        className={`workbench-row group ${repo.missing ? 'cursor-grab' : 'cursor-pointer'} ${pointedState !== null && !repoStates(check).includes(pointedState) ? 'is-aside' : ''}`}
      >
        <span className="flex w-5 shrink-0 items-center">
          {selectable && (
            <input
              type="checkbox"
              // At rest only a selection keeps the boxes on screen.
              className={`file-check transition-opacity duration-150 focus-visible:opacity-100 group-hover:opacity-100 ${selectedCount > 0 ? '' : 'opacity-0'}`}
              checked={selectedRepoPaths.includes(repo.path)}
              onChange={() => toggleRepoSelection(repo.path)}
              disabled={isBusy}
              aria-label={t.selectToUpdate(repo.name)}
            />
          )}
        </span>
        <button
          onClick={() => openRepository(repo.path)}
          disabled={isBusy || repo.missing}
          className="flex min-w-0 flex-1 items-center gap-4 rounded-sm py-1 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-border active:scale-[0.995]"
        >
          <RepoLane check={check} missing={repo.missing} title={laneTitle} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span title={repo.name} className={`truncate text-body font-semibold leading-5 ${repo.missing ? 'text-secondary-text' : 'text-primary-text'}`}>{repo.name}</span>
            <span className="truncate text-caption text-secondary-text" title={repo.path}>
              {check?.branch && (
                <>
                  <span className="font-mono text-meta">{check.branch}</span>
                  {' · '}
                </>
              )}
              {repo.missing && <span className="text-attention-orange">{`${t.folderNotFound} · `}</span>}
              {repo.path}
            </span>
            {result && (
              <span className={`text-caption ${outcomeClass(result.outcome)}`}>
                {t.outcome[result.outcome]}: {result.message}
              </span>
            )}
          </span>
        </button>

        {/* What last happened in it, or why it could not be read. */}
        <span className={`hidden min-w-0 flex-[0.8] truncate text-caption lg:block ${check?.state === 'failed' ? 'text-danger-red' : 'text-secondary-text'}`} title={note}>
          {note}
        </span>

        {/* State, said in numbers: the lane draws it, these count it. */}
        <span className="flex w-[104px] shrink-0 items-center gap-2.5 max-sm:hidden lg:w-[132px]">
          {chips.map((chip) => (
            <span key={chip.title} className={`inline-flex items-center gap-0.5 text-caption font-semibold tabular-nums ${chip.tone}`} title={chip.title} aria-label={chip.title}>
              <chip.icon size={13} aria-hidden />
              {chip.value}
            </span>
          ))}
          {(chips.length === 0 || check?.refreshing) && (
            <span title={check?.message}>
              <FetchCheckBadge check={check} />
            </span>
          )}
        </span>

        <span className="relative flex w-[132px] shrink-0 items-center justify-end touch:w-[212px] touch:gap-3">
          {lastCommit && (
            <time
              dateTime={lastCommit.date}
              title={new Date(lastCommit.date).toLocaleString(locale)}
              className="truncate text-caption tabular-nums text-secondary-text transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0"
            >
              {relativeTime(locale, lastCommit.date)}
            </time>
          )}
        <span className="pointer-events-none absolute right-0 flex items-center opacity-0 transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 touch:pointer-events-auto touch:static touch:opacity-100">
          {/* Keyboard-reachable equivalent of dragging the row; folders are only the manual mode's. */}
          {grouping === 'manual' && (
            <button
              type="button"
              onClick={() => setMoveTarget(moveTarget === repo.path ? null : repo.path)}
              className="btn-ghost shrink-0 px-1.5 text-caption"
              title={t.moveToFolder}
              aria-label={t.moveToFolderAria(repo.name)}
              aria-expanded={moveTarget === repo.path}
            >
              <FolderInput size={14} />
            </button>
          )}
          {!repo.missing && check && check.state !== 'checking' && !check.refreshing && check.state !== 'noRemote' && (
            <button
              type="button"
              onClick={() => void fetchRecentRepo(repo.path)}
              disabled={isBusy}
              className="btn-ghost shrink-0 px-1.5 text-caption"
              title={t.fetchRecheck}
              aria-label={t.fetchAria(repo.name)}
            >
              <CloudDownload size={14} />
            </button>
          )}
          {(check?.behind ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => setPullTarget({ path: repo.path, name: repo.name })}
              disabled={isBusy}
              className="btn-ghost shrink-0 px-1.5 text-caption"
              title={t.pull}
              aria-label={t.pullAria(repo.name)}
            >
              <ArrowDownToLine size={14} />
            </button>
          )}
          <button
            onClick={() => removeRecentRepo(repo.path)}
            disabled={isBusy}
            className="shrink-0 rounded-md p-1.5 text-tertiary-text hover:bg-danger-red-soft hover:text-danger-red"
            aria-label={t.removeAria(repo.name)}
            title={t.removeTitle}
          >
            <Trash2 size={15} />
          </button>
        </span>

        </span>

        {grouping === 'manual' && moveTarget === repo.path && (
          <MoveToGroupMenu
            groups={repoGroups}
            currentGroupId={repo.groupId}
            onSelect={(groupId) => {
              setMoveTarget(null)
              void moveRepoToGroup(repo.path, groupId)
            }}
            onClose={() => setMoveTarget(null)}
          />
        )}
      </li>
    )
  }

  const [createOpen, setCreateOpen] = useState(false)
  function handleCreate(): void {
    setCreateOpen(true)
  }

  // The store keeps recents most-recently-opened first: the head is the one that was just left.
  const recentlyOpened = recentRepos.filter((r) => !r.missing).slice(0, 3)

  /** What the two lanes are, said at their ends. */
  function laneLabels(check: RepoUpdateStatus): ComponentProps<typeof RepoLane>['labels'] {
    const hasRemote = check.state !== 'noRemote' && check.state !== 'noDefaultBranch'
    const diverged = check.state === 'diverged'
    const behind = diverged ? check.localDefaultBehind : check.behindDefault
    const ahead = diverged ? check.localDefaultAhead : check.ahead
    const local = [ahead > 0 && t.laneToPush(ahead), check.localChanges > 0 && t.laneChanged(check.localChanges)].filter(Boolean)
    return {
      remote: hasRemote
        ? { title: `origin/${check.defaultBranch ?? ''}`, detail: behind > 0 ? t.laneToPull(behind) : t.laneNothingNew }
        : { title: t.noRemoteOwner, detail: t.laneOnlyHere },
      local: { title: (diverged ? check.defaultBranch : check.branch) ?? '', detail: local.join(' · ') || t.laneNothingToPush }
    }
  }

  function renderRecent(repo: RecentRepository, index: number): JSX.Element {
    const check = recentRepoChecks[repo.path]
    const lastCommit = check?.lastCommit ?? null
    const when = lastCommit && relativeTime(locale, lastCommit.date)
    if (index > 0) {
      return (
        <button
          key={repo.path}
          type="button"
          onClick={() => openRepository(repo.path)}
          disabled={isBusy}
          title={repo.path}
          aria-label={t.openRecent(repo.name)}
          data-tone={repoTone(check)}
          className="lit-pane start-next group/next"
        >
          <RepoLane check={check} missing={false} size="card" />
          <span className="flex w-full items-end gap-3">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-title font-semibold text-primary-text">{repo.name}</span>
              <span className="start-ink block truncate text-caption">{[check?.branch, when].filter(Boolean).join(' · ')}</span>
            </span>
            <ArrowRight size={17} className="start-ink mb-0.5 shrink-0 transition-transform duration-300 group-hover/next:translate-x-1" aria-hidden />
          </span>
        </button>
      )
    }
    return (
      <article key={repo.path} data-tone={repoTone(check)} className="lit-pane start-current">
        <RepoLane check={check} missing={false} size="hero" labels={check && laneLabels(check)} />
        <div className="min-w-0">
          <h2 className="start-name" title={repo.path}>
            {repo.name}
          </h2>
          <p className={`mt-1.5 line-clamp-2 text-body ${check?.state === 'failed' ? 'text-danger-red' : 'start-ink'}`}>
            {check?.state === 'failed' ? check.message : [lastCommit?.subject, when].filter(Boolean).join(' · ') || repo.path}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={() => openRepository(repo.path)} disabled={isBusy} className="btn-primary" aria-label={t.openRecent(repo.name)}>
              <ArrowRight size={15} aria-hidden />
              {t.resume}
            </button>
            {(check?.behind ?? 0) > 0 && (
              <button type="button" onClick={() => setPullTarget({ path: repo.path, name: repo.name })} disabled={isBusy} className="btn-secondary" aria-label={t.pullAria(repo.name)}>
                <ArrowDownToLine size={15} aria-hidden />
                {t.pull}
              </button>
            )}
          </div>
        </div>
      </article>
    )
  }

  const stateLabels: { state: RepoState; tone: string; label: (n: number) => string }[] = [
    { state: 'behind', tone: 'bg-attention-orange', label: t.summaryBehind },
    { state: 'diverged', tone: 'bg-warning-amber', label: t.summaryDiverged },
    { state: 'changes', tone: 'bg-command-blue', label: t.summaryChanges },
    { state: 'failed', tone: 'bg-danger-red', label: t.summaryFailed },
    { state: 'ok', tone: 'bg-success-green', label: t.summaryOk }
  ]

  return (
    <div className="relative h-full">
      <section ref={scrollRef} className="h-full overflow-y-auto [scrollbar-gutter:stable]">
        <div className="start">
          <header className="flex flex-wrap items-center gap-2">
            <h1 className="start-title mr-auto text-[26px] font-semibold leading-9 tracking-[-0.03em] text-primary-text">
              {recentRepos.length > 0 ? t.resumeTitle : t.repositories}
            </h1>
            {hasGithubAccount === false && (
              <button type="button" onClick={() => setLoginModalOpen(true)} disabled={isBusy} title={t.signInGithubHint} className="btn-ghost">
                <Github size={15} />
                {t.signInGithub}
              </button>
            )}
            <button type="button" onClick={handleOpen} disabled={isBusy || isScanningFolder} title={t.openHint} className="btn-primary">
              {isScanningFolder ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <FolderOpen size={15} aria-hidden />}
              {t.openRepository}
            </button>
            <button type="button" onClick={() => setShowClone(true)} disabled={isBusy} title={t.cloneHint} className="btn-secondary">
              <DownloadCloud size={15} aria-hidden />
              {t.clone}
            </button>
            <button type="button" onClick={handleCreate} disabled={isBusy} title={t.createHint} className="btn-secondary">
              <FolderPlus size={15} aria-hidden />
              {t.create}
            </button>
          </header>

          {/* While cloning, the modal shows this same error inside itself. */}
          {error && !showClone && (
            <div className="flex w-full items-center gap-2 rounded-md bg-danger-red-soft px-4 py-2.5 text-body text-danger-red" role="alert">
              <AlertCircle size={14} className="shrink-0" aria-hidden />
              <span className="flex-1">{error}</span>
              <button type="button" className="hit-area rounded-sm p-1 hover:bg-hover-overlay" onClick={clearError} aria-label={messages.common.dismissError}>
                <X size={14} />
              </button>
            </div>
          )}

          {recentlyOpened.length > 0 && (
            <section aria-label={t.recentlyOpened} className="start-recent">
              {recentlyOpened.map(renderRecent)}
            </section>
          )}

          {recentRepos.length === 0 ? (
            <EmptyBench title={t.emptyTitle} body={t.emptyBody} />
          ) : (
            <section aria-labelledby="start-repositories" className="mt-3 flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                <h2 id="start-repositories" className="mr-auto flex items-baseline gap-2 text-headline font-semibold text-primary-text">
                  {t.repositories}
                  <span className="text-title font-medium tabular-nums text-secondary-text">{recentRepos.length}</span>
                </h2>
                <div className="-mr-2.5 flex flex-wrap">
                  {stateLabels.map(
                    ({ state, tone, label }) =>
                      summary.counts[state] > 0 && (
                        <button key={state} type="button" aria-pressed={pointedState === state} onClick={() => setPressedState(pointedState === state ? null : state)} className="start-state">
                          <span className={`size-2 rounded-full ${tone}`} aria-hidden />
                          {label(summary.counts[state])}
                        </button>
                      )
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label className="start-search">
                  <Search size={15} aria-hidden />
                  <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t.filterPlaceholder} aria-label={t.filterAria} />
                </label>
                <div className="clone-segmented" role="radiogroup" aria-label={t.groupingAria}>
                  <SegmentThumb activeKey={grouping} />
                  {(['manual', 'auto'] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={grouping === value}
                      title={value === 'auto' ? t.groupingAutoHint : undefined}
                      onClick={() => {
                        setGrouping(value)
                        saveRepoGrouping(value)
                      }}
                      className="clone-segment"
                    >
                      {value === 'manual' ? t.groupingManual : t.groupingAuto}
                    </button>
                  ))}
                </div>
                {grouping === 'manual' && (
                  <button type="button" onClick={() => void handleCreateGroup()} disabled={isBusy} className="btn-ghost gap-1.5 text-caption">
                    <FolderPlus size={14} aria-hidden />
                    {t.newFolder}
                  </button>
                )}
                {updatablePaths.length > 0 && !allUpdatableSelected && (
                  <button type="button" onClick={selectAllUpdatableRepos} disabled={isBusy} className="btn-ghost text-caption text-command-blue">
                    {t.selectOutdated(updatablePaths.length)}
                  </button>
                )}
              </div>

              {(summary.checking || scanFinishing) && summary.total > 0 && (
                <div className={`progress-reveal max-w-md${summary.checking ? '' : ' is-leaving'}`}>
                  <div className="mb-1.5 flex items-baseline justify-between gap-3 text-caption">
                    <span className={summary.checking ? 'agent-busy-shimmer' : 'text-secondary-text'}>{t.summaryChecking}</span>
                    <span className="tabular-nums text-tertiary-text">
                      {t.summaryCheckingCount(Math.floor(summary.progress), summary.total)}
                    </span>
                  </div>
                  <ProgressBar
                    percent={(summary.progress / summary.total) * 100}
                    label={t.summaryChecking}
                    active={summary.checking}
                    done={!summary.checking}
                  />
                </div>
              )}

              {batchSummary && (
                <div className="flex items-center gap-2 rounded-md bg-obsidian-panel px-3 py-2 text-caption text-secondary-text">
                  <Check size={13} className="shrink-0 text-success-green" aria-hidden />
                  <span className="flex-1">{batchSummary}</span>
                  <button type="button" className="hit-area rounded-sm p-1 hover:bg-hover-overlay" onClick={clearBatchResults} aria-label={t.dismissBatchSummary}>
                    <X size={13} />
                  </button>
                </div>
              )}

              <div className="start-list">
                <HoverGlass />
                {needle ? (
                filtered.length === 0 ? (
                  <p className="px-2 py-8 text-center text-body text-secondary-text">{t.noMatches(query.trim())}</p>
                ) : (
                  <ul>{filtered.map(renderRepoCard)}</ul>
                )
              ) : grouping === 'auto' ? (
                <div className="flex flex-col gap-1">
                  {ownerGroups.map(({ owner, repos }) => {
                    const key = owner?.toLowerCase() ?? ''
                    return (
                      <RepoGroupSection
                        key={key}
                        id={null}
                        name={owner ?? t.noRemoteOwner}
                        count={repos.length}
                        collapsed={collapsedOwners.has(key)}
                        icon={owner === null ? CloudOff : isGitHubOwner(owner) ? Github : Server}
                        onToggleCollapsed={() => {
                          const next = new Set(collapsedOwners)
                          if (!next.delete(key)) next.add(key)
                          setCollapsedOwners(next)
                          saveCollapsedOwners(next)
                        }}
                      >
                        <ul>{repos.map(renderRepoCard)}</ul>
                      </RepoGroupSection>
                    )
                  })}
                  {/* Still on screen while their owner is read, after the groups so those don't move under them. */}
                  {ownersPending.length > 0 && (
                    <div>
                      <p className="flex items-center gap-2 px-3 py-2 text-caption text-tertiary-text" role="status">
                        <Loader2 size={13} className="animate-spin" aria-hidden /> {t.readingOwners(ownersPending.length)}
                      </p>
                      <ul>{ownersPending.map(renderRepoCard)}</ul>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  {repoGroups.map((group) => (
                    <RepoGroupSection
                      key={group.id}
                      id={group.id}
                      name={group.name}
                      count={reposByGroup.get(group.id)?.length ?? 0}
                      collapsed={group.collapsed}
                      startEditing={group.id === newGroupId}
                      onToggleCollapsed={() => void toggleRepoGroupCollapsed(group.id)}
                      onRename={(name) => {
                        setNewGroupId(null)
                        void renameRepoGroup(group.id, name)
                      }}
                      onDelete={() => setGroupToDelete(group)}
                      onDropRepo={(path) => void moveRepoToGroup(path, group.id)}
                    >
                      <ul>{(reposByGroup.get(group.id) ?? []).map(renderRepoCard)}</ul>
                    </RepoGroupSection>
                  ))}

                  {/* Stays mounted while dragging even when empty, so a row can be
                      pulled back out of a folder. */}
                  {(ungrouped.length > 0 || repoGroups.length === 0 || draggingPath !== null) && (
                    <RepoGroupSection
                      id={null}
                      name={t.noFolder}
                      count={ungrouped.length}
                      collapsed={ungroupedCollapsed}
                      onToggleCollapsed={() => setUngroupedCollapsed((v) => !v)}
                      onDropRepo={(path) => void moveRepoToGroup(path, null)}
                    >
                      <ul>{ungrouped.map(renderRepoCard)}</ul>
                    </RepoGroupSection>
                  )}
                </div>
                )}
              </div>
            </section>
          )}
        </div>
      </section>

      {(selectedCount > 0 || isBatchUpdating) && (
        <div className="start-batch">
          <button type="button" onClick={clearRepoSelection} disabled={isBusy} className="btn-ghost">
            {t.deselectAll}
          </button>
          <button type="button" onClick={() => void updateSelectedRepos()} disabled={isBusy || selectedCount === 0} className="btn-primary">
            {isBatchUpdating ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <ArrowDownToLine size={14} aria-hidden />}
            {isBatchUpdating ? t.updating : t.updateSelected(selectedCount)}
          </button>
        </div>
      )}

      <CreateRepositoryDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={(path, options) => {
          setCreateOpen(false)
          void createRepository(path, options)
        }}
      />
      <GithubLoginModal open={loginModalOpen} onClose={() => setLoginModalOpen(false)} host="github.com" onSuccess={() => setLoginModalOpen(false)} />

      <CloneModal
        open={showClone}
        onClose={() => {
          setShowClone(false)
          // The error belonged to the attempt shown inside the modal — unless
          // the clone opened a repository, whose warning (a fork's upstream
          // that failed to link) is for the repository view.
          if (!useRepoStore.getState().currentRepoPath) useRepoStore.getState().clearError()
        }}
      />

      <RepoPickerModal
        open={foundRepoPaths !== null}
        repoPaths={foundRepoPaths ?? []}
        onConfirm={handleConfirmRepoPicker}
        onCancel={() => setFoundRepoPaths(null)}
      />

      <ConfirmDialog
        open={groupToDelete !== null}
        title={t.deleteFolderTitle(groupToDelete?.name ?? '')}
        message={t.deleteFolderMessage}
        confirmLabel={t.deleteFolderConfirm}
        danger
        onCancel={() => setGroupToDelete(null)}
        onConfirm={() => {
          const target = groupToDelete
          setGroupToDelete(null)
          if (target) void deleteRepoGroup(target.id)
        }}
      />
      <ConfirmDialog
        open={pullTarget !== null}
        title={t.pullTitle(pullTarget?.name ?? '')}
        message={t.pullMessage}
        confirmLabel={t.pullConfirm}
        onCancel={() => setPullTarget(null)}
        onConfirm={() => {
          const target = pullTarget
          setPullTarget(null)
          if (target) void pullRecentRepo(target.path)
        }}
      />
    </div>
  )
}

/** First run: the bench drawn empty — a trunk waiting for its first branch. */
function EmptyBench({ title, body }: { title: string; body: string }): JSX.Element {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 px-4 py-14 text-center">
      <svg width="260" height="96" viewBox="0 0 260 96" aria-hidden className="rise-in">
        <path d="M 10 48 L 90 48" stroke="var(--color-tertiary-text)" strokeWidth={2.5} strokeLinecap="round" opacity={0.5} className="lane-path" />
        <path d="M 90 48 C 112 48, 104 22, 128 22 L 210 22" stroke="var(--color-attention-orange)" strokeWidth={2.5} fill="none" strokeLinecap="round" strokeDasharray="2 7" />
        <path d="M 90 48 C 112 48, 104 74, 128 74 L 210 74" stroke="var(--color-command-blue)" strokeWidth={2.5} fill="none" strokeLinecap="round" strokeDasharray="2 7" />
        <circle cx={90} cy={48} r={6} fill="var(--color-obsidian-panel)" stroke="var(--color-tertiary-text)" strokeWidth={2.5} />
        <circle cx={222} cy={22} r={7} fill="var(--color-obsidian-panel)" stroke="var(--color-attention-orange)" strokeWidth={2.5} strokeDasharray="3 2.5" />
        <circle cx={222} cy={74} r={7} fill="var(--color-obsidian-panel)" stroke="var(--color-command-blue)" strokeWidth={2.5} strokeDasharray="3 2.5" />
      </svg>
      <div className="flex max-w-[46ch] flex-col gap-2">
        <h3 className="text-headline font-semibold text-primary-text">{title}</h3>
        <p className="text-body text-pretty text-secondary-text">{body}</p>
      </div>
    </div>
  )
}

export default InitialView
