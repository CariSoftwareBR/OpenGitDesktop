import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  AlertTriangle,
  ArrowLeft,
  CaseSensitive,
  Check,
  FileDiff,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  StepForward,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Search,
  Sparkles,
  Undo2,
  WandSparkles
} from 'lucide-react'
import { splitStatus, useRepoStore } from '../store/repoStore'
import SegmentThumb from '../components/SegmentThumb'
import SectionHint from '../components/SectionHint'
import { useAppSettingsStore } from '../store/appSettingsStore'
import { aiNotConfiguredMessage } from '../../../shared/aiPrompts'
import { getActiveAiConfig, isAiConfigured, useAiStore } from '../store/aiStore'
import { useAiUi } from '../lib/useAiUi'
import { changedFilesText, generateCommitMessage } from '../lib/ai/commitMessage'
import { captureDust, prefersReducedMotion, type Dust } from '../lib/disintegrate'
import { NARROW_LAYOUT_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import { useClickOutside } from '../lib/useClickOutside'
import { useMenuKeyboard } from '../lib/useMenuKeyboard'
import DiffViewer from '../components/DiffViewer'
import ConflictResolver from '../components/ConflictResolver'
import ConfirmDialog from '../components/ConfirmDialog'
import ProtectedBranchDialog from '../components/ProtectedBranchDialog'
import SensitiveFilesDialog from '../components/SensitiveFilesDialog'
import CaseCollisionDialog from '../components/CaseCollisionDialog'
import { openSettings } from '../lib/openAiSettings'
import type { SensitiveFinding } from '../../../shared/sensitiveFiles'
import { DEFAULT_APP_SETTINGS } from '../../../shared/settings'
import { directPushBlock } from '../lib/branchProtection'
import type { BranchRules } from '../../../shared/github'
import FileContextMenu, { type FileContextMenuTarget } from '../components/FileContextMenu'
import { basename } from '../lib/path'
import { ignoreSensitive, stagedFindings, unstageSensitive } from '../lib/sensitive'
import { isConflicted, type CaseCollision, type FileLineStat, type StatusEntry } from '../../../shared/git'
import { relativeTime } from '../lib/relativeTime'
import { useLocale, useT } from '../lib/i18n'
import CommitIdentityNotice from '../components/CommitIdentityNotice'
import EmptyState from '../components/EmptyState'

type FlatEntry =
  | { kind: 'conflict'; entry: StatusEntry }
  | { kind: 'staged'; entry: StatusEntry }
  | { kind: 'unstaged'; entry: StatusEntry }

type VirtualRow =
  | { key: string; type: 'staged-header'; count: number }
  | { key: string; type: 'unstaged-header'; count: number }
  | { key: string; type: 'file'; kind: 'staged' | 'unstaged'; entry: StatusEntry; flatIdx: number }
  | { key: string; type: 'empty-unstaged' }

const FILE_ROW_ESTIMATE = 36
const SECTION_HEADER_ESTIMATE = 40
const EMPTY_ROW_ESTIMATE = 32

/** Above this many filtered files, eager DOM rows start to jank on scroll. */
const VIRTUALIZE_FILE_THRESHOLD = 60

const MIN_SIDEBAR_WIDTH = 240
const MAX_SIDEBAR_WIDTH = 640
const DEFAULT_SIDEBAR_WIDTH = 340
const MIN_COMMIT_PANEL_HEIGHT = 160
const MAX_COMMIT_PANEL_HEIGHT = 520
const DEFAULT_COMMIT_PANEL_HEIGHT = 280
/** Git's own convention: a summary that fits 72 columns stays whole in `log --oneline` and on GitHub. */
const SUMMARY_SOFT_LIMIT = 72
// The shortcuts accept Ctrl or Cmd (ctrlKey || metaKey); the help shows the one this keyboard has.
const MOD_KEY = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl'

function rowId(kind: FlatEntry['kind'], path: string): string {
  return `file-row-${kind}-${encodeURIComponent(path)}`
}

const LAST_COMMIT_MENU =
  'fixed z-30 w-[15.5rem] rounded-md border border-default-border bg-coal-raised p-1 shadow-floating'
const LAST_COMMIT_ITEM =
  'flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-caption text-primary-text transition-[background-color,transform] duration-100 hover:bg-hover-overlay focus-visible:bg-hover-overlay focus-visible:outline-none active:scale-[0.98] active:bg-primary-text/15'

function LastCommitMenu({
  disabled,
  muted,
  onUndo,
  onAmend
}: {
  disabled: boolean
  /** The attached commit button is disabled: match its dimmed look at rest so the pair reads as one object. */
  muted: boolean
  onUndo: () => void
  onAmend: () => void
}): JSX.Element {
  const t = useT().changes
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const openRef = useRef(false)
  useLayoutEffect(() => {
    openRef.current = open
  })
  const close = useCallback(() => {
    if (!openRef.current) return
    setOpen(false)
    triggerRef.current?.focus()
  }, [])
  useClickOutside([wrapRef, menuRef], close)
  useMenuKeyboard(menuRef, open, close)

  function toggle(): void {
    if (disabled) return
    if (!open && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      const width = 248
      setPos({
        top: rect.top - 6,
        left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
      })
    }
    setOpen((v) => !v)
  }

  return (
    <div className="relative shrink-0" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t.lastCommitActions}
        title={t.lastCommitActions}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            toggle()
          }
        }}
        // Right half of the split commit button: square where it meets the
        // commit button, rounded on the outside. No press scale, so the two
        // halves never pull apart. While the commit half is disabled this one
        // stays usable but dims to match it, lighting up on hover/focus.
        className={`btn-primary rounded-l-none px-2.5 active:scale-100 ${muted && !open ? 'is-muted' : ''}`}
      >
        <MoreHorizontal size={16} aria-hidden />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={t.lastCommitActions}
            style={{ top: pos.top, left: pos.left, transform: 'translateY(-100%)' }}
            className={LAST_COMMIT_MENU}
          >
            <button
              type="button"
              role="menuitem"
              className={LAST_COMMIT_ITEM}
              onClick={() => {
                setOpen(false)
                onUndo()
              }}
            >
              <Undo2 size={14} className="shrink-0 text-tertiary-text" aria-hidden />
              {t.undoLastCommit}
            </button>
            <button
              type="button"
              role="menuitem"
              className={LAST_COMMIT_ITEM}
              onClick={() => {
                setOpen(false)
                onAmend()
              }}
            >
              <Pencil size={14} className="shrink-0 text-tertiary-text" aria-hidden />
              {t.amendLast}
            </button>
          </div>,
          document.body
        )}
    </div>
  )
}

function labelIdFor(kind: 'staged' | 'unstaged', path: string): string {
  return `${kind}-label-${encodeURIComponent(path)}`
}

function UnstagedSectionHeader({
  count,
  bulkAction,
  onStageAll,
  onDiscardAll
}: {
  count: number
  bulkAction: 'stage' | 'unstage' | 'discard' | null
  onStageAll: () => void
  onDiscardAll: () => void
}): JSX.Element {
  const busy = bulkAction !== null
  const t = useT().changes
  return (
    <div role="row" aria-label={t.unstagedRow(count)} className="mt-2 px-3 py-2">
      <div role="gridcell" className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="files-section-title is-unstaged">
          {t.unstaged} <span className="count-badge">{count}</span>
          <SectionHint text={t.unstagedHint} />
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onDiscardAll}
            disabled={count === 0 || busy}
            title={t.discardGroupTitle}
            aria-label={t.discardAllAria}
            className="section-action is-danger"
          >
            {bulkAction === 'discard' && <Loader2 size={12} className="animate-spin" aria-hidden />}
            {bulkAction === 'discard' ? t.discarding : t.discardAll}
          </button>
          <button
            type="button"
            onClick={onStageAll}
            disabled={count === 0 || busy}
            className="section-action is-primary"
          >
            {bulkAction === 'stage' && <Loader2 size={12} className="animate-spin" aria-hidden />}
            {bulkAction === 'stage' ? t.staging : t.stageAll}
          </button>
        </span>
      </div>
    </div>
  )
}

/** The letter git itself uses for the side of the change this row shows; untracked reads "U". */
function statusCode(entry: StatusEntry, staged: boolean): string {
  if (entry.index === '?' && entry.worktree === '?') return 'U'
  const code = staged ? entry.index : entry.worktree !== ' ' ? entry.worktree : entry.index
  return code === ' ' || code === '?' ? 'M' : code
}

function StatusBadge({ code }: { code: string }): JSX.Element {
  const t = useT().changes
  const label = t.statusLabel[code] ?? code
  return (
    <span className={`file-status is-${code}`} title={label} aria-label={label}>
      {code}
    </span>
  )
}

function LineStat({ stat }: { stat: FileLineStat }): JSX.Element {
  const t = useT().changes
  if (stat.binary) return <span className="shrink-0 text-caption text-tertiary-text">{t.binary}</span>
  return (
    <span className="flex shrink-0 gap-1.5 text-right text-caption tabular-nums" aria-label={t.linesAria(stat.additions, stat.deletions)}>
      {stat.additions > 0 && <span className="min-w-6 text-diff-add-ink">+{stat.additions}</span>}
      {stat.deletions > 0 && <span className="min-w-6 text-danger-red">−{stat.deletions}</span>}
    </span>
  )
}

function splitPath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? { name: path, dir: '' } : { name: path.slice(slash + 1), dir: path.slice(0, slash) }
}

/** One changed file — the same row in the staged and unstaged lists, virtualized or not. */
function FileRow({
  entry,
  kind,
  selected,
  focused,
  stat,
  onToggle,
  onSelect,
  onDiscard,
  onContextMenu
}: {
  entry: StatusEntry
  kind: 'staged' | 'unstaged'
  selected: boolean
  focused: boolean
  stat?: FileLineStat
  onToggle: () => void
  onSelect: () => void
  onDiscard?: () => void
  onContextMenu: (e: React.MouseEvent) => void
}): JSX.Element {
  const t = useT().changes
  const staged = kind === 'staged'
  const labelId = labelIdFor(kind, entry.path)
  const { name, dir } = splitPath(entry.path)
  return (
    <li
      id={rowId(kind, entry.path)}
      role="row"
      aria-label={staged ? t.fileRowStaged(entry.path) : t.fileRowUnstaged(entry.path)}
      aria-selected={selected}
      onContextMenu={onContextMenu}
      className={`list-row file-row group h-9 ${selected ? 'is-selected' : focused ? 'ring-1 ring-command-blue/50' : ''}`}
    >
      <div role="gridcell" className="flex min-w-0 flex-1 items-center gap-2.5">
        <input
          type="checkbox"
          checked={staged}
          aria-labelledby={labelId}
          onChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          className="file-check"
        />
        <button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
          <StatusBadge code={statusCode(entry, staged)} />
          <span id={labelId} className="sr-only">
            {entry.path}
          </span>
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5" title={entry.path} aria-hidden>
            <span className={`max-w-full shrink-0 truncate text-body text-primary-text ${selected ? 'font-semibold' : ''}`}>{name}</span>
            {dir && <span className="min-w-0 truncate text-caption text-tertiary-text">{dir}</span>}
          </span>
        </button>
        {/* The way to discard takes the place of the numbers, which keep to the edge. */}
        {stat && (
          <span className={onDiscard ? 'transition-opacity group-hover:opacity-0 group-has-[.file-discard:focus-visible]:opacity-0' : undefined}>
            <LineStat stat={stat} />
          </span>
        )}
        {onDiscard && (
          <button
            type="button"
            title={t.discard}
            aria-label={t.discardFileAria(entry.path)}
            onClick={onDiscard}
            className="file-discard absolute right-1.5 rounded-sm p-1.5 text-tertiary-text opacity-0 transition-[opacity,color,background-color] group-hover:opacity-100 touch:static touch:opacity-100 hover:bg-hover-overlay hover:text-danger-red focus-visible:opacity-100 active:scale-95"
          >
            <RotateCcw size={13} aria-hidden />
          </button>
        )}
      </div>
    </li>
  )
}

/**
 * The working tree in one line: how many files, how many lines, and a bar
 * split by kind of change in the same colors as the file badges.
 */
function ChangeMeter({
  entries,
  stagedCount,
  lines
}: {
  entries: { code: string }[]
  stagedCount: number
  lines: { additions: number; deletions: number } | null
}): JSX.Element {
  const t = useT().changes
  const groups = [
    { key: 'A', count: entries.filter((e) => e.code === 'A').length },
    { key: 'U', count: entries.filter((e) => e.code === 'U').length },
    { key: 'M', count: entries.filter((e) => !['A', 'U', 'D', '!'].includes(e.code)).length },
    { key: 'D', count: entries.filter((e) => e.code === 'D').length },
    { key: '!', count: entries.filter((e) => e.code === '!').length }
  ].filter((g) => g.count > 0)
  const total = Math.max(1, entries.length)
  return (
    <div className="change-meter shrink-0 px-3 pt-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-body font-semibold text-primary-text">{t.filesChanged(entries.length)}</span>
        {lines && (lines.additions > 0 || lines.deletions > 0) && (
          <span className="shrink-0 text-caption font-medium tabular-nums" aria-label={t.linesAria(lines.additions, lines.deletions)}>
            <span className="text-diff-add-ink">+{lines.additions}</span> <span className="text-danger-red">−{lines.deletions}</span>
          </span>
        )}
      </div>
      <div className="mt-2 flex h-1.5 gap-[2px] overflow-hidden rounded-full" aria-hidden>
        {groups.map((g) => (
          <span key={g.key} className={`change-meter-seg is-${g.key === '!' ? 'X' : g.key}`} style={{ flexGrow: g.count / total }} title={`${g.key === '!' ? t.conflicts : (t.statusLabel[g.key] ?? g.key)}: ${g.count}`} />
        ))}
      </div>
      <p className="mt-1.5 text-caption text-tertiary-text">{t.stagedShort(stagedCount)}</p>
    </div>
  )
}

function ChangesView(): JSX.Element {
  const status = useRepoStore((s) => s.status)
  const selectedFile = useRepoStore((s) => s.selectedFile)
  const diffText = useRepoStore((s) => s.diffText)
  const conflictContent = useRepoStore((s) => s.conflictContent)
  const isBusy = useRepoStore((s) => s.isBusy)
  const branches = useRepoStore((s) => s.branches)
  const selectFile = useRepoStore((s) => s.selectFile)
  const clearSelectedFile = useRepoStore((s) => s.clearSelectedFile)
  const stagePaths = useRepoStore((s) => s.stagePaths)
  const unstagePaths = useRepoStore((s) => s.unstagePaths)
  const discardPaths = useRepoStore((s) => s.discardPaths)
  const ignorePatterns = useRepoStore((s) => s.ignorePatterns)
  const resolveCaseCollision = useRepoStore((s) => s.resolveCaseCollision)
  const [caseDialog, setCaseDialog] = useState<CaseCollision | null>(null)
  const commitChanges = useRepoStore((s) => s.commitChanges)
  const createBranch = useRepoStore((s) => s.createBranch)
  const [protectedBlock, setProtectedBlock] = useState<{ branch: string; rules: BranchRules } | null>(null)
  const undoLastCommit = useRepoStore((s) => s.undoLastCommit)
  const amendCommit = useRepoStore((s) => s.amendCommit)
  const applyHunk = useRepoStore((s) => s.applyHunk)
  const isHunkBusy = useRepoStore((s) => s.isHunkBusy)
  const log = useRepoStore((s) => s.log)
  const abortMerge = useRepoStore((s) => s.abortMerge)
  const continueOperation = useRepoStore((s) => s.continueOperation)
  const setError = useRepoStore((s) => s.setError)
  const currentRepoPath = useRepoStore((s) => s.currentRepoPath)
  const clearError = useRepoStore((s) => s.clearError)
  const commitAndPush = useAppSettingsStore((s) => s.settings?.commitAndPush ?? false)
  const sensitiveCheckMode = useAppSettingsStore((s) => s.settings?.sensitiveCheckMode ?? DEFAULT_APP_SETTINGS.sensitiveCheckMode)
  // `amend`: found on the way to amending the last commit, not to a new one.
  const [sensitiveFindings, setSensitiveFindings] = useState<{ list: SensitiveFinding[]; amend: boolean } | null>(null)
  const aiSettings = useAiStore((s) => s.settings)
  const aiApiKey = useAiStore((s) => s.apiKey)
  const aiLanguage = useLocale()
  const aiNotConfigured = aiNotConfiguredMessage(aiLanguage)
  const t = useT().changes
  const ui = useAiUi()
  const aiBusy = useAiStore((s) => s.isBusy)
  const explainDiff = useAiStore((s) => s.explainDiff)
  const aiConfigured = isAiConfigured(aiSettings, aiApiKey)

  // For an untracked file `diffText` holds the file's raw content, so a checked-in
  // .patch/.diff would look like a real diff and offer hunk actions that would then
  // apply unrelated content. Decide from the status entry, not from the text.
  const selectedEntry = selectedFile ? status?.entries.find((item) => item.path === selectedFile.path) : undefined
  const selectedIsUntracked = selectedEntry?.index === '?' && selectedEntry.worktree === '?'
  const hunkMode = useMemo<'stage' | 'unstage' | 'none'>(() => {
    if (!selectedFile || selectedFile.conflicted) return 'none'
    if (!selectedEntry || selectedIsUntracked) return 'none'
    if (!diffText.startsWith('diff ')) return 'none'
    return selectedFile.staged ? 'unstage' : 'stage'
  }, [selectedFile, selectedEntry, selectedIsUntracked, diffText])

  const summary = useRepoStore((s) => s.commitSummary)
  const description = useRepoStore((s) => s.commitDescription)
  const setCommitDraft = useRepoStore((s) => s.setCommitDraft)
  const setSummary = (value: string): void => setCommitDraft({ summary: value })
  const setDescription = (value: string): void => setCommitDraft({ description: value })
  const [filter, setFilter] = useState('')
  const [generating, setGenerating] = useState(false)
  const [committing, setCommitting] = useState(false)
  const commitDustRef = useRef<{ dust: Dust; paths: Set<string>; left: boolean } | null>(null)
  // Synchronous twin of `committing`: two quick Ctrl+Enter presses both land
  // before the re-render that would disable the shortcut.
  const committingRef = useRef(false)
  const commitPanelRef = useRef<HTMLDivElement>(null)
  const [justCommitted, setJustCommitted] = useState(false)
  const [bulkAction, setBulkAction] = useState<'stage' | 'unstage' | 'discard' | null>(null)
  const [focus, setFocus] = useState({ row: '', index: 0 })
  const [confirm, setConfirm] = useState<
    | { type: 'abort' }
    | { type: 'discard'; paths: string[] }
    | { type: 'undo' }
    | { type: 'amend' }
    | null
  >(null)
  const [aiError, setAiError] = useState<string | null>(null)
  const [liveMessage, setLiveMessage] = useState('')
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH)
  const [commitPanelHeight, setCommitPanelHeight] = useState(DEFAULT_COMMIT_PANEL_HEIGHT)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    target: FileContextMenuTarget
    fullPath: string | null
    fileExists: boolean
  } | null>(null)
  const draggingRef = useRef(false)
  const commitPanelDraggingRef = useRef(false)

  const listRef = useRef<HTMLDivElement>(null)
  const summaryId = useId()
  const statusRegionId = useId()
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY)
  const showFileDetail = narrow && selectedFile !== null

  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      draggingRef.current = true
      const startX = e.clientX
      const startWidth = sidebarWidth
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!draggingRef.current) return
        const next = startWidth + (moveEvent.clientX - startX)
        setSidebarWidth(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, next)))
      }
      function onMouseUp(): void {
        draggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [sidebarWidth]
  )

  // commitPanelHeight is only a floor: the summary wrapping or the hint can hold
  // the panel taller. The divider reports and resizes from the real height, so
  // a drag or arrow key never starts from a size that isn't on screen.
  const [renderedPanelHeight, setRenderedPanelHeight] = useState(DEFAULT_COMMIT_PANEL_HEIGHT)
  const panelObserverRef = useRef<ResizeObserver | null>(null)
  const setCommitPanelNode = useCallback((el: HTMLDivElement | null) => {
    commitPanelRef.current = el
    panelObserverRef.current?.disconnect()
    panelObserverRef.current = null
    if (!el) return
    const observer = new ResizeObserver(() => setRenderedPanelHeight(Math.round(el.getBoundingClientRect().height)))
    observer.observe(el)
    panelObserverRef.current = observer
  }, [])

  const handleCommitPanelResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      commitPanelDraggingRef.current = true
      const startY = e.clientY
      const startHeight = renderedPanelHeight
      document.body.style.cursor = 'row-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!commitPanelDraggingRef.current) return
        // Dragging the top edge: moving up grows the panel.
        const next = startHeight - (moveEvent.clientY - startY)
        setCommitPanelHeight(Math.min(MAX_COMMIT_PANEL_HEIGHT, Math.max(MIN_COMMIT_PANEL_HEIGHT, next)))
      }
      function onMouseUp(): void {
        commitPanelDraggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [renderedPanelHeight]
  )

  // Kept between renders: typing a message must not walk every changed file again.
  const { staged, unstaged, conflicted } = useMemo(() => splitStatus(status), [status])
  const caseCollisions = status?.caseCollisions ?? []

  // +/- per file. Refetched whenever status changes: a `diff --numstat` pair
  // that never blocks the list, which renders without it. One at a time: in a
  // big repository, ticking files quickly would pile them up.
  const [lineStats, setLineStats] = useState<{ staged: Map<string, FileLineStat>; unstaged: Map<string, FileLineStat> } | null>(null)
  const countingRepo = useRef<string | null>(null)
  const [recount, setRecount] = useState(0)
  const recountNeeded = useRef(false)
  useEffect(() => {
    if (!currentRepoPath || !status) return
    if (countingRepo.current === currentRepoPath) {
      recountNeeded.current = true
      return
    }
    countingRepo.current = currentRepoPath
    recountNeeded.current = false
    let alive = true
    window.api.git
      .workingTreeStats(currentRepoPath)
      .then((stats) => {
        if (!alive) return
        setLineStats({
          staged: new Map(stats.staged.map((row) => [row.path, row])),
          unstaged: new Map(stats.unstaged.map((row) => [row.path, row]))
        })
      })
      .catch(() => undefined)
      .finally(() => {
        if (countingRepo.current !== currentRepoPath) return
        countingRepo.current = null
        if (recountNeeded.current) setRecount((n) => n + 1)
      })
    return () => {
      alive = false
    }
  }, [currentRepoPath, status, recount])

  const meterEntries = useMemo(() => {
    const byPath = new Map<string, { code: string }>()
    for (const entry of conflicted) byPath.set(entry.path, { code: '!' })
    for (const entry of unstaged) if (!byPath.has(entry.path)) byPath.set(entry.path, { code: statusCode(entry, false) })
    for (const entry of staged) if (!byPath.has(entry.path)) byPath.set(entry.path, { code: statusCode(entry, true) })
    return [...byPath.values()]
  }, [staged, unstaged, conflicted])
  const meterLines = useMemo(() => {
    if (!lineStats) return null
    let additions = 0
    let deletions = 0
    for (const row of [...lineStats.staged.values(), ...lineStats.unstaged.values()]) {
      additions += row.additions
      deletions += row.deletions
    }
    return { additions, deletions }
  }, [lineStats])
  const selectedStat = selectedFile ? (selectedFile.staged ? lineStats?.staged : lineStats?.unstaged)?.get(selectedFile.path) : undefined
  const { detachedHead } = useT().tools
  const currentBranch = branches.find((b) => b.isCurrent)?.name ?? (status ? (status.branch ?? detachedHead) : 'main')

  const filteredStaged = useMemo(
    () => staged.filter((e) => e.path.toLowerCase().includes(filter.toLowerCase())),
    [staged, filter]
  )
  const filteredUnstaged = useMemo(
    () => unstaged.filter((e) => e.path.toLowerCase().includes(filter.toLowerCase())),
    [unstaged, filter]
  )
  const totalCount = staged.length + unstaged.length + conflicted.length
  const canConcludeMerge = Boolean(status?.mergeInProgress) && conflicted.length === 0
  // A rebase, cherry-pick or revert ends with --continue, not with a commit of its own.
  const sequenceOperation = status?.operation && status.operation !== 'merge' ? status.operation : null

  const flatEntries = useMemo<FlatEntry[]>(() => {
    return [
      ...conflicted.map((entry) => ({ kind: 'conflict' as const, entry })),
      ...filteredStaged.map((entry) => ({ kind: 'staged' as const, entry })),
      ...filteredUnstaged.map((entry) => ({ kind: 'unstaged' as const, entry }))
    ]
  }, [conflicted, filteredStaged, filteredUnstaged])

  // The focus stays on its file when a refresh puts others above it; once the file
  // leaves the list (staged, filtered out), the one that took its place has it.
  const focusIndex = useMemo(() => {
    const at = flatEntries.findIndex((f) => rowId(f.kind, f.entry.path) === focus.row)
    return at >= 0 ? at : Math.max(0, Math.min(focus.index, flatEntries.length - 1))
  }, [flatEntries, focus])

  const virtualRows = useMemo<VirtualRow[]>(() => {
    const indexByKey = new Map<string, number>()
    flatEntries.forEach((f, i) => indexByKey.set(`${f.kind}:${f.entry.path}`, i))

    const rows: VirtualRow[] = [{ key: 'staged-header', type: 'staged-header', count: filteredStaged.length }]
    for (const entry of filteredStaged) {
      rows.push({
        key: `staged:${entry.path}`,
        type: 'file',
        kind: 'staged',
        entry,
        flatIdx: indexByKey.get(`staged:${entry.path}`) ?? -1
      })
    }
    rows.push({ key: 'unstaged-header', type: 'unstaged-header', count: filteredUnstaged.length })
    if (filteredUnstaged.length === 0) {
      rows.push({ key: 'empty-unstaged', type: 'empty-unstaged' })
    } else {
      for (const entry of filteredUnstaged) {
        rows.push({
          key: `unstaged:${entry.path}`,
          type: 'file',
          kind: 'unstaged',
          entry,
          flatIdx: indexByKey.get(`unstaged:${entry.path}`) ?? -1
        })
      }
    }
    return rows
  }, [filteredStaged, filteredUnstaged, flatEntries])

  const shouldVirtualize = filteredStaged.length + filteredUnstaged.length >= VIRTUALIZE_FILE_THRESHOLD

  const fileVirtualizer = useVirtualizer({
    count: shouldVirtualize ? virtualRows.length : 0,
    getScrollElement: () => listRef.current,
    estimateSize: (index) => {
      const row = virtualRows[index]
      if (!row) return FILE_ROW_ESTIMATE
      if (row.type === 'staged-header' || row.type === 'unstaged-header') return SECTION_HEADER_ESTIMATE
      if (row.type === 'empty-unstaged') return EMPTY_ROW_ESTIMATE
      return FILE_ROW_ESTIMATE
    },
    // Keyed like the rows themselves: staging moves a file between sections,
    // and index-keyed measurements would then belong to a different row.
    getItemKey: (index) => virtualRows[index]?.key ?? index,
    overscan: 16
  })

  useEffect(() => {
    const item = flatEntries[focusIndex]
    const row = item ? rowId(item.kind, item.entry.path) : ''
    if (row !== focus.row || focusIndex !== focus.index) setFocus({ row, index: focusIndex })
  }, [flatEntries, focusIndex, focus])

  useEffect(() => {
    if (narrow) return
    if (totalCount === 0) {
      // Nothing left to show: drop a selection that points at a file which is
      // no longer changed (e.g. a conflict resolved to the current version).
      if (selectedFile) clearSelectedFile()
      return
    }
    const current = selectedFile
    const stillPresent =
      current !== null &&
      (current.conflicted
        ? conflicted.some((e) => e.path === current.path)
        : current.staged
          ? staged.some((e) => e.path === current.path)
          : unstaged.some((e) => e.path === current.path))
    if (stillPresent) return
    const first = conflicted[0] ?? staged[0] ?? unstaged[0]
    if (!first) return
    const isStaged = staged.some((e) => e.path === first.path) && !conflicted.some((e) => e.path === first.path)
    void selectFile(first.path, isStaged)
  }, [narrow, totalCount, selectedFile, conflicted, staged, unstaged, selectFile, clearSelectedFile])

  useEffect(() => {
    // Not when a refresh moved the focused row: the user may have scrolled elsewhere.
    if (!shouldVirtualize || focusIndex !== focus.index) return
    const item = flatEntries[focusIndex]
    if (!item || item.kind === 'conflict') return
    const rowIndex = virtualRows.findIndex(
      (r) => r.type === 'file' && r.kind === item.kind && r.entry.path === item.entry.path
    )
    if (rowIndex >= 0) fileVirtualizer.scrollToIndex(rowIndex, { align: 'auto' })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only react to focus changes
  }, [focusIndex, shouldVirtualize])

  /** The on-screen band of the staged rows, clipped to the list's viewport. */
  function stagedRowsRect(): DOMRect | null {
    const list = listRef.current
    if (!list) return null
    const rows = list.querySelectorAll<HTMLElement>('[id^="file-row-staged-"]')
    if (rows.length === 0) return null
    const bounds = list.getBoundingClientRect()
    let top = Infinity
    let bottom = -Infinity
    rows.forEach((row) => {
      const r = row.getBoundingClientRect()
      top = Math.min(top, r.top)
      bottom = Math.max(bottom, r.bottom)
    })
    top = Math.max(top, bounds.top)
    bottom = Math.min(bottom, bounds.bottom)
    return bottom > top ? new DOMRect(bounds.left, top, bounds.width, bottom - top) : null
  }

  // Only what was committed: the next message may already be typed.
  function clearCommitted(): void {
    const after = useRepoStore.getState()
    if (after.commitSummary === summary) setSummary('')
    if (after.commitDescription === description) setDescription('')
  }

  // `skipSensitiveCheck`: the user already saw the warning and chose to commit anyway.
  async function handleCommit(options?: { skipSensitiveCheck?: boolean }): Promise<void> {
    // Ctrl+Enter reaches here too, so the button's in-flight guards
    // (a generation, a pull or another repository action) live here as well.
    if (committingRef.current || generating || useRepoStore.getState().isBusy) return
    if (sequenceOperation) return
    if (!canConcludeMerge && (!summary.trim() || staged.length === 0)) return
    committingRef.current = true
    setCommitting(true)
    setAiError(null)
    try {
      // The checks and the snapshot of the staged rows don't depend on each
      // other, so they run side by side: one after another they added up to a
      // visible pause between the click and the commit.
      // - Branch protection is asked here as well as in the store so the answer
      //   is a dialog that offers the way out, not just an error banner.
      // - A merge being concluded only records what both histories already
      //   hold.
      // - The snapshot is the dust the rows turn into once they leave the list
      //   (layout effect below); a check that stops the commit drops it unseen.
      const scan = !canConcludeMerge && currentRepoPath && options?.skipSensitiveCheck !== true
      const rect = prefersReducedMotion() ? null : stagedRowsRect()
      const [block, findings, dust] = await Promise.all([
        directPushBlock(status),
        scan ? stagedFindings(currentRepoPath) : [],
        rect ? captureDust(rect, { mount: false }).catch(() => null) : null
      ])
      // Another repository opened during the checks: this message is not for it.
      const left = (): boolean => useRepoStore.getState().currentRepoPath !== currentRepoPath
      if (left()) return
      commitDustRef.current = dust && { dust, paths: new Set(staged.map((e) => e.path)), left: false }
      if (block) {
        setProtectedBlock(block)
        return
      }
      if (findings.length > 0) {
        setSensitiveFindings({ list: findings, amend: false })
        return
      }
      const committed = await commitChanges(summary.trim(), description.trim())
      if (left() || !committed) return
      clearCommitted()
      // The commit is there, but the push after it failed: the banner says so.
      if (useRepoStore.getState().error) return
      setJustCommitted(true)
      const success = commitAndPush ? t.committedAndPushed(currentBranch) : t.committed(currentBranch)
      setLiveMessage(success)
      setTimeout(() => setJustCommitted(false), 1800)
    } finally {
      committingRef.current = false
      setCommitting(false)
      // Rows that never left mean the commit didn't land: no dust.
      const pending = commitDustRef.current
      commitDustRef.current = null
      if (!pending?.left) pending?.dust.discard()
    }
  }

  // The rows crumble the moment they leave the list, that is, as soon as the
  // commit lands. A push after it (commit-and-push) runs on under the button's
  // own progress instead of holding the rows frozen for the whole network trip.
  // Before paint, so the rows never blink out ahead of their snapshot. Only
  // once none of the snapshotted files is staged any more — a status refresh
  // from elsewhere mid-commit mustn't set it off early.
  useLayoutEffect(() => {
    const pending = commitDustRef.current
    if (!pending || pending.left || staged.some((e) => pending.paths.has(e.path))) return
    pending.left = true
    void pending.dust.play()
  }, [staged])

  async function handleGenerateWithAi(): Promise<void> {
    if (!currentRepoPath || staged.length === 0) return
    setGenerating(true)
    setAiError(null)
    try {
      const { settings, apiKey } = await getActiveAiConfig()
      const diff = await window.api.git.diffStagedAll(currentRepoPath)
      const statusText = changedFilesText(staged)
      const generated = await generateCommitMessage(settings, apiKey, currentBranch, statusText, diff)
      const now = useRepoStore.getState()
      // Another repository, or a message typed meanwhile (the fields unlock when this view is left and reopened).
      if (now.currentRepoPath !== currentRepoPath || now.commitSummary !== summary || now.commitDescription !== description) return
      setSummary(generated.summary)
      setDescription(generated.description)
      setLiveMessage(t.aiSummaryGenerated)
    } catch (err) {
      setAiError(err instanceof Error ? err.message : String(err))
    } finally {
      setGenerating(false)
    }
  }

  function requestDiscard(paths: string | string[]): void {
    const list = Array.isArray(paths) ? paths : [paths]
    if (list.length === 0) return
    setConfirm({ type: 'discard', paths: list })
  }

  function requestDiscardAll(): void {
    requestDiscard(filteredUnstaged.map((e) => e.path))
  }

  async function openFileContextMenu(e: React.MouseEvent, entry: StatusEntry): Promise<void> {
    e.preventDefault()
    e.stopPropagation()
    const untracked = entry.index === '?' && entry.worktree === '?'
    const conflicted = isConflicted(entry)
    let fullPath: string | null = null
    let fileExists = false
    if (currentRepoPath) {
      try {
        fullPath = await window.api.fs.resolveRepoPath(currentRepoPath, entry.path)
        fileExists = await window.api.fs.pathExists(fullPath)
      } catch {
        fullPath = null
        fileExists = false
      }
    }
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: { path: entry.path, conflicted, untracked, discardable: !conflicted && entry.worktree !== ' ' },
      fullPath,
      fileExists
    })
  }

  async function handleCopyPath(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setLiveMessage(t.pathCopied)
    } catch {
      setLiveMessage(t.pathCopyFailed)
    }
  }

  async function handleShowInExplorer(path: string): Promise<void> {
    if (!currentRepoPath) return
    try {
      await window.api.shell.showItemInFolder(currentRepoPath, path)
    } catch (err) {
      setLiveMessage(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleOpenDefault(path: string): Promise<void> {
    if (!currentRepoPath) return
    try {
      await window.api.shell.openPath(currentRepoPath, path)
    } catch (err) {
      setLiveMessage(err instanceof Error ? err.message : String(err))
    }
  }

  /** `kind`: the row acted on. A partly staged file has one on each side. */
  function toggleStage(entry: StatusEntry, kind: 'staged' | 'unstaged'): void {
    if (kind === 'staged') unstagePaths([entry.path])
    else stagePaths([entry.path])
  }

  async function handleStageAll(): Promise<void> {
    setBulkAction('stage')
    try {
      await stagePaths(filteredUnstaged.map((e) => e.path))
      setLiveMessage(t.stagedCount(filteredUnstaged.length))
    } finally {
      setBulkAction(null)
    }
  }

  async function handleUnstageAll(): Promise<void> {
    setBulkAction('unstage')
    try {
      await unstagePaths(filteredStaged.map((e) => e.path))
      setLiveMessage(t.unstagedCount(filteredStaged.length))
    } finally {
      setBulkAction(null)
    }
  }

  function selectFlat(index: number): void {
    const item = flatEntries[index]
    if (!item) return
    setFocus({ row: rowId(item.kind, item.entry.path), index })
    if (item.kind === 'conflict') selectFile(item.entry.path, false)
    else if (item.kind === 'staged') selectFile(item.entry.path, true)
    else selectFile(item.entry.path, false)
  }

  // Tab reaches rows the arrows did not: the keys act on the row that has the focus.
  function handleListFocus(e: React.FocusEvent): void {
    const row = (e.target as HTMLElement).closest('[role="row"]')?.id ?? ''
    const index = flatEntries.findIndex((f) => rowId(f.kind, f.entry.path) === row)
    if (index >= 0) setFocus({ row, index })
  }

  function handleListKeyDown(e: React.KeyboardEvent): void {
    if (flatEntries.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      selectFlat(Math.min(focusIndex + 1, flatEntries.length - 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      selectFlat(Math.max(focusIndex - 1, 0))
      return
    }
    // Ctrl+Enter commits (below): it must not also take the focused file out of the commit.
    if ((e.key === ' ' || e.key === 'Enter') && !e.ctrlKey && !e.metaKey) {
      // A checkbox, a discard or a section button answers its own keys.
      if ((e.target as HTMLElement).closest('.file-check, .file-discard, .section-action')) return
      const item = flatEntries[focusIndex]
      if (!item || item.kind === 'conflict') return
      e.preventDefault()
      // The file leaves this section: its neighbour is next, not the row that lands in its place.
      const next = [focusIndex + 1, focusIndex - 1].find((i) => flatEntries[i]?.kind === item.kind)
      if (next !== undefined) setFocus({ row: rowId(item.kind, flatEntries[next].entry.path), index: next })
      toggleStage(item.entry, item.kind)
    }
  }

  useEffect(() => {
    function onGlobalKey(e: KeyboardEvent): void {
      if (confirm) return
      const target = e.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        // Typing elsewhere (the docked AI chat, a dialog) must not commit:
        // Ctrl+Enter there means "send", and the summary may already be filled.
        if (typing && !(target && commitPanelRef.current?.contains(target))) return
        e.preventDefault()
        void handleCommit()
        return
      }
      if (typing) return
      // Shift makes the letter a capital one.
      const key = e.key.toLowerCase()
      if (key === 's' && (e.ctrlKey || e.metaKey) && e.shiftKey) {
        e.preventDefault()
        void handleStageAll()
        return
      }
      if (key === 'u' && (e.ctrlKey || e.metaKey) && e.shiftKey) {
        e.preventDefault()
        void handleUnstageAll()
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
    // No deps: the handlers read almost everything on screen (the message above all), and
    // one kept from an older render would commit what was typed before.
  })

  async function handleContinue(skip: boolean): Promise<void> {
    if (!sequenceOperation) return
    const operation = sequenceOperation
    const result = await continueOperation(skip)
    if (!result) return
    const stoppedAgain = (useRepoStore.getState().status?.entries ?? []).some(isConflicted)
    // git's own words (an empty commit says to skip it); new conflicts show in the list instead.
    if (result.exitCode !== 0 && !stoppedAgain) setError(result.stderr.trim() || result.stdout.trim())
    else if (result.exitCode === 0) setLiveMessage(t.operationContinued(operation))
  }

  // `skipSensitiveCheck`: as in handleCommit. What is staged goes into the amended commit too.
  async function handleAmend(options?: { skipSensitiveCheck?: boolean }): Promise<void> {
    if (!currentRepoPath || committingRef.current) return
    committingRef.current = true
    try {
      const findings = options?.skipSensitiveCheck ? [] : await stagedFindings(currentRepoPath)
      if (useRepoStore.getState().currentRepoPath !== currentRepoPath) return
      if (findings.length > 0) {
        setSensitiveFindings({ list: findings, amend: true })
        return
      }
      await amendCommit(summary.trim() || undefined, description.trim() || undefined)
      const after = useRepoStore.getState()
      if (after.currentRepoPath === currentRepoPath && !after.error) clearCommitted()
      setLiveMessage(t.lastCommitAmended)
    } finally {
      committingRef.current = false
    }
  }

  async function runConfirmed(): Promise<void> {
    if (!confirm) return
    const action = confirm
    setConfirm(null)
    if (action.type === 'abort') {
      clearError()
      await abortMerge()
      setLiveMessage(sequenceOperation ? t.operationAborted(sequenceOperation) : t.mergeAborted)
      return
    }
    if (action.type === 'undo') {
      await undoLastCommit()
      setLiveMessage(t.lastCommitUndone)
      return
    }
    if (action.type === 'amend') {
      await handleAmend()
      return
    }
    if (action.paths.length > 1) setBulkAction('discard')
    try {
      await discardPaths(action.paths)
      setLiveMessage(
        action.paths.length === 1 ? t.discardedOne(action.paths[0]) : t.discardedMany(action.paths.length)
      )
    } finally {
      setBulkAction(null)
    }
  }

  function isRowFocused(kind: FlatEntry['kind'], path: string): boolean {
    const item = flatEntries[focusIndex]
    return item?.kind === kind && item.entry.path === path
  }

  // New (untracked) files go to the OS trash on discard; changes to tracked
  // files are restored from git and really are gone — say which applies.
  function discardMessage(paths: string[]): string {
    const untrackedPaths = new Set(
      (status?.entries ?? []).filter((e) => e.index === '?' && e.worktree === '?').map((e) => e.path)
    )
    const newCount = paths.filter((p) => untrackedPaths.has(p)).length
    const subject =
      paths.length === 1 ? t.discardSubjectOne(basename(paths[0])) : t.discardSubjectMany(paths.length)
    if (newCount === paths.length) {
      return paths.length === 1 ? t.discardNewOne(basename(paths[0])) : t.discardNewMany(paths.length)
    }
    const trashNote = newCount > 0 ? t.discardTrashNote(newCount) : ''
    return t.discardLost(subject, trashNote)
  }

  // Once the staged rows are gone the commit has landed: what's left of the
  // wait is the push, so the button says so while the rows crumble.
  const commitLabel = committing
    ? commitAndPush && !canConcludeMerge && staged.length === 0
      ? t.pushingAfterCommit
      : t.committing
    : justCommitted
      ? t.commitCreated
      : canConcludeMerge
        ? commitAndPush
          ? t.concludeMergeAndPush
          : t.concludeMerge
        : commitAndPush
          ? t.commitAndPushTo(currentBranch)
          : t.commitTo(currentBranch)

  const commitButtonDisabled =
    isBusy ||
    committing ||
    generating ||
    sequenceOperation !== null ||
    (!canConcludeMerge && (!summary.trim() || staged.length === 0))

  // One notice at a time: in the pane when there is one, in the list when it is all there is.
  // The rows leave as soon as the commit lands, but their frozen dust
  // snapshot stays until the whole operation (push included) is done.
  // Hold the notice until then so it arrives with the crumble.
  const cleanTree = !committing && (
    <EmptyState icon={Check} tone="success" title={t.cleanTree} hint={t.cleanTreeHint} className="h-full justify-center px-4 py-8">
      {log[0] && (
        <p className="mt-2 max-w-[260px] truncate text-caption text-tertiary-text" title={log[0].summary}>
          {t.lastCommitLine(log[0].summary, relativeTime(aiLanguage, log[0].date))}
        </p>
      )}
    </EmptyState>
  )

  const commitDisabledReason = sequenceOperation
    ? t.commitBlockedByOperation(sequenceOperation)
    : canConcludeMerge
    ? null
    : totalCount === 0
      ? null
      : generating
        ? t.waitForAgent
        : staged.length === 0
        ? t.stageAtLeastOne
        : !summary.trim()
          ? t.writeSummary
          : null

  return (
    <div className="flex h-full">
      <h1 className="sr-only">{t.title}</h1>
      <div
        className={`flex flex-col overflow-hidden ${narrow ? (showFileDetail ? 'hidden' : 'min-w-0 w-full') : 'shrink-0'}`}
        style={narrow ? undefined : { width: sidebarWidth }}
      >
        <div id={statusRegionId} className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {liveMessage}
        </div>

        {sequenceOperation && (
          <section className="border-b border-warning-amber/20 bg-warning-amber-soft p-3">
            <h2 className="mb-2 flex items-center gap-1.5 text-label uppercase tracking-wide text-warning-amber">
              <GitMerge size={13} aria-hidden /> {t.operationInProgress(sequenceOperation)}
            </h2>
            <p className="mb-2 text-caption text-secondary-text">
              {conflicted.length > 0 ? t.operationConflictsHint : t.operationResolvedHint}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleContinue(false)}
                disabled={isBusy || conflicted.length > 0}
                className="btn-primary flex-1 justify-center"
              >
                <StepForward size={13} aria-hidden /> {t.continueOperation}
              </button>
              <button
                type="button"
                onClick={() => setConfirm({ type: 'abort' })}
                disabled={isBusy}
                className="btn-secondary flex-1 justify-center border-warning-amber/40 text-warning-amber"
              >
                {t.abortOperation}
              </button>
            </div>
            {conflicted.length === 0 && staged.length === 0 && unstaged.every((entry) => entry.worktree === '?') && (
              <button type="button" onClick={() => void handleContinue(true)} disabled={isBusy} className="btn-secondary mt-2 w-full justify-center">
                {t.skipEmptyCommit}
              </button>
            )}
          </section>
        )}

        {canConcludeMerge && (
          <section className="border-b border-warning-amber/20 bg-warning-amber-soft p-3">
            <h2 className="mb-2 flex items-center gap-1.5 text-label uppercase tracking-wide text-warning-amber">
              <GitMerge size={13} aria-hidden /> {t.mergeInProgress}
            </h2>
            <p className="mb-2 text-caption text-secondary-text">{t.mergeResolvedHint}</p>
            <button
              type="button"
              onClick={() => setConfirm({ type: 'abort' })}
              disabled={isBusy}
              className="btn-secondary w-full justify-center border-warning-amber/40 text-warning-amber"
            >
              {t.abortMerge}
            </button>
          </section>
        )}

        {conflicted.length > 0 && (
          <section className="border-b border-warning-amber/20 bg-warning-amber-soft p-3">
            <h2 className="mb-2 flex items-center gap-1.5 text-label uppercase tracking-wide text-warning-amber">
              <AlertTriangle size={13} aria-hidden /> {t.conflicts}
              <span className="count-badge bg-warning-amber/20 text-warning-amber">{conflicted.length}</span>
            </h2>
            {!sequenceOperation && <p className="mb-2 text-caption text-secondary-text">{t.conflictsHint}</p>}
            <ul className="flex flex-col gap-0.5">
              {conflicted.map((entry) => {
                const flatIdx = flatEntries.findIndex((f) => f.kind === 'conflict' && f.entry.path === entry.path)
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      onClick={() => selectFlat(flatIdx)}
                      onContextMenu={(e) => void openFileContextMenu(e, entry)}
                      className={`list-row w-full text-left ${selectedFile?.path === entry.path ? 'is-selected' : isRowFocused('conflict', entry.path) ? 'ring-1 ring-command-blue/50' : ''}`}
                    >
                      <AlertTriangle size={14} className="shrink-0 text-warning-amber" aria-hidden />
                      <span className="truncate text-body text-primary-text" title={entry.path}>
                        {entry.path}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            {/* A stash that conflicted has nothing to abort. */}
            {status?.mergeInProgress && (
              <button
                type="button"
                onClick={() => setConfirm({ type: 'abort' })}
                disabled={isBusy}
                className="btn-secondary mt-2 w-full justify-center border-warning-amber/40 text-warning-amber"
              >
                {t.abortMerge}
              </button>
            )}
          </section>
        )}

        {caseCollisions.length > 0 && (
          <section className="border-b border-warning-amber/20 bg-warning-amber-soft p-3">
            <h2 className="mb-2 flex items-center gap-1.5 text-label uppercase tracking-wide text-warning-amber">
              <CaseSensitive size={14} aria-hidden /> {t.caseTitle}
            </h2>
            <p className="mb-2.5 text-caption text-secondary-text">{t.caseHint}</p>
            <ul className="flex flex-col gap-2.5">
              {caseCollisions.map((collision) => {
                const first = collision.versions[0].path
                const folder = first.includes('/') ? first.slice(0, first.lastIndexOf('/') + 1) : ''
                return (
                  <li key={first}>
                    {folder && (
                      <p className="truncate font-mono text-caption text-tertiary-text" title={folder}>
                        {folder}
                      </p>
                    )}
                    <p className="mb-2 flex flex-wrap items-center gap-1.5">
                      {collision.versions.map((v) => (
                        <span
                          key={v.path}
                          className="max-w-full truncate rounded border border-warning-amber/30 bg-obsidian-panel/60 px-1.5 py-0.5 font-mono text-caption text-primary-text"
                          title={v.path}
                        >
                          {v.path.slice(folder.length)}
                        </span>
                      ))}
                    </p>
                    <button
                      type="button"
                      onClick={() => setCaseDialog(collision)}
                      disabled={isBusy}
                      className="btn-secondary w-full justify-center border-warning-amber/40 text-warning-amber"
                    >
                      {t.caseFix}
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}

        {totalCount > 0 && <ChangeMeter entries={meterEntries} stagedCount={staged.length} lines={meterLines} />}

        <div className="p-3 pb-1">
          <div className="flex items-center gap-2">
            <label className="field flex h-[34px] min-w-0 flex-1 items-center gap-2 py-0">
              <Search size={14} className="shrink-0 text-tertiary-text" aria-hidden />
              <input
                type="text"
                placeholder={t.filterFiles}
                aria-label={t.filterFiles}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-body text-primary-text outline-none placeholder:text-tertiary-text"
              />
            </label>
            <SectionHint align="right">
              <p className="mb-2 font-medium text-primary-text">{t.shortcuts}</p>
              <dl className="space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <dt className="kbd">↑ ↓</dt>
                  <dd className="text-right">{t.shortcutNavigate}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="kbd">{t.keySpace}</dt>
                  <dd className="text-right">{t.shortcutToggle}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="kbd">{MOD_KEY} + Enter</dt>
                  <dd className="text-right">{t.shortcutCommit}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="kbd">{MOD_KEY} + Shift + S</dt>
                  <dd className="text-right">{t.shortcutStageAll}</dd>
                </div>
              </dl>
            </SectionHint>
          </div>
        </div>

        {totalCount === 0 ? (
          <div className="flex min-h-0 flex-1 flex-col">{narrow && cleanTree}</div>
        ) : (
          <div
            ref={listRef}
            tabIndex={0}
            role="grid"
            aria-label={t.changedFiles}
            aria-activedescendant={
              flatEntries[focusIndex]
                ? rowId(flatEntries[focusIndex].kind, flatEntries[focusIndex].entry.path)
                : undefined
            }
            onKeyDown={handleListKeyDown}
            onFocus={handleListFocus}
            className="relative flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-command-blue"
          >
            {shouldVirtualize ? (
              <div className="relative w-full" style={{ height: fileVirtualizer.getTotalSize() }}>
                {fileVirtualizer.getVirtualItems().map((vRow) => {
                  const row = virtualRows[vRow.index]
                  return (
                    <div
                      key={row.key}
                      data-index={vRow.index}
                      ref={fileVirtualizer.measureElement}
                      className="absolute top-0 left-0 w-full"
                      style={{ transform: `translateY(${vRow.start}px)` }}
                    >
                      {row.type === 'staged-header' ? (
                        <div role="row" aria-label={t.stagedRow(row.count)} className="px-3 py-2">
                          <div role="gridcell" className="flex items-center justify-between">
                            <span className="files-section-title is-staged">
                              {t.staged} <span className="count-badge">{row.count}</span>
                              <SectionHint text={t.stagedHint} />
                            </span>
                            <button
                              type="button"
                              onClick={handleUnstageAll}
                              disabled={row.count === 0 || bulkAction !== null}
                              className="section-action is-primary"
                            >
                              {bulkAction === 'unstage' && <Loader2 size={12} className="animate-spin" aria-hidden />}
                              {bulkAction === 'unstage' ? t.unstaging : t.unstageAll}
                            </button>
                          </div>
                        </div>
                      ) : row.type === 'unstaged-header' ? (
                        <UnstagedSectionHeader
                          count={row.count}
                          bulkAction={bulkAction}
                          onStageAll={handleStageAll}
                          onDiscardAll={requestDiscardAll}
                        />
                      ) : row.type === 'empty-unstaged' ? (
                        <div role="row">
                          <div role="gridcell" className="px-3 py-2 text-caption text-tertiary-text">{t.noUnstaged}</div>
                        </div>
                      ) : (
                        (() => {
                          const { entry, kind, flatIdx } = row
                          const staged = kind === 'staged'
                          return (
                            <ul role="presentation" className={`px-1.5 ${bulkAction === (staged ? 'unstage' : 'stage') || (!staged && bulkAction === 'discard') ? 'pointer-events-none opacity-40' : ''}`}>
                              <FileRow
                                entry={entry}
                                kind={kind}
                                selected={selectedFile?.path === entry.path && selectedFile.staged === staged}
                                focused={isRowFocused(kind, entry.path)}
                                stat={(staged ? lineStats?.staged : lineStats?.unstaged)?.get(entry.path)}
                                onToggle={() => toggleStage(entry, kind)}
                                onSelect={() => selectFlat(flatIdx)}
                                onDiscard={staged ? undefined : () => requestDiscard(entry.path)}
                                onContextMenu={(e) => void openFileContextMenu(e, entry)}
                              />
                            </ul>
                          )
                        })()
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <>
            <SegmentThumb
              activeKey={`${selectedFile?.path}:${selectedFile?.staged}`}
              vertical
            />
            <div role="row" aria-label={t.stagedRow(filteredStaged.length)} className="px-3 py-2">
              <div role="gridcell" className="flex items-center justify-between">
                <span className="files-section-title is-staged">
                  {t.staged} <span className="count-badge">{filteredStaged.length}</span>
                  <SectionHint text={t.stagedHint} />
                </span>
                <button
                  type="button"
                  onClick={handleUnstageAll}
                  disabled={filteredStaged.length === 0 || bulkAction !== null}
                  className="section-action is-primary"
                >
                  {bulkAction === 'unstage' && <Loader2 size={12} className="animate-spin" aria-hidden />}
                  {bulkAction === 'unstage' ? t.unstaging : t.unstageAll}
                </button>
              </div>
            </div>
            <ul role="presentation" className={`flex flex-col gap-0.5 px-1.5 transition-opacity duration-150 ${bulkAction === 'unstage' ? 'pointer-events-none opacity-40' : ''}`}>
              {filteredStaged.map((entry) => {
                const flatIdx = flatEntries.findIndex((f) => f.kind === 'staged' && f.entry.path === entry.path)
                return (
                  <FileRow
                    key={entry.path}
                    entry={entry}
                    kind="staged"
                    selected={Boolean(selectedFile?.path === entry.path && selectedFile.staged)}
                    focused={isRowFocused('staged', entry.path)}
                    stat={lineStats?.staged.get(entry.path)}
                    onToggle={() => toggleStage(entry, 'staged')}
                    onSelect={() => selectFlat(flatIdx)}
                    onContextMenu={(e) => void openFileContextMenu(e, entry)}
                  />
                )
              })}
            </ul>

            <UnstagedSectionHeader
              count={filteredUnstaged.length}
              bulkAction={bulkAction}
              onStageAll={handleStageAll}
              onDiscardAll={requestDiscardAll}
            />
            <ul role="presentation" className={`flex flex-col gap-0.5 px-1.5 transition-opacity duration-150 ${bulkAction === 'stage' || bulkAction === 'discard' ? 'pointer-events-none opacity-40' : ''}`}>
              {filteredUnstaged.map((entry) => {
                const flatIdx = flatEntries.findIndex((f) => f.kind === 'unstaged' && f.entry.path === entry.path)
                return (
                  <FileRow
                    key={entry.path}
                    entry={entry}
                    kind="unstaged"
                    selected={Boolean(selectedFile?.path === entry.path && !selectedFile.staged)}
                    focused={isRowFocused('unstaged', entry.path)}
                    stat={lineStats?.unstaged.get(entry.path)}
                    onToggle={() => toggleStage(entry, 'unstaged')}
                    onSelect={() => selectFlat(flatIdx)}
                    onDiscard={() => requestDiscard(entry.path)}
                    onContextMenu={(e) => void openFileContextMenu(e, entry)}
                  />
                )
              })}
              {filteredUnstaged.length === 0 && (
                <li role="row" className="px-2 py-2 text-caption text-tertiary-text">
                  <span role="gridcell">{t.noUnstaged}</span>
                </li>
              )}
            </ul>
              </>
            )}
          </div>
        )}

        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t.resizeCommitPanel}
          aria-valuemin={MIN_COMMIT_PANEL_HEIGHT}
          aria-valuemax={MAX_COMMIT_PANEL_HEIGHT}
          aria-valuenow={renderedPanelHeight}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
          tabIndex={0}
          onPointerDown={handleCommitPanelResizeStart}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              setCommitPanelHeight(Math.min(MAX_COMMIT_PANEL_HEIGHT, renderedPanelHeight + 16))
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setCommitPanelHeight(Math.max(MIN_COMMIT_PANEL_HEIGHT, renderedPanelHeight - 16))
            }
          }}
          className="touch-none h-1.5 shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue"
        />

        <div
          ref={setCommitPanelNode}
          className={`flex shrink-0 flex-col gap-2 overflow-y-auto p-3 ${narrow ? 'pr-[88px]' : ''}`}
          // A floor, not a fixed height: when the summary wraps or the hint
          // shows, the panel grows (the file list above gives way) instead of
          // scrolling the commit button off its bottom edge.
          style={{ minHeight: commitPanelHeight }}
        >
          <div className="flex shrink-0 items-center justify-between gap-2">
            <h2 className="text-caption font-semibold text-secondary-text">{t.commitHeading}</h2>
            <button
              type="button"
              onClick={handleGenerateWithAi}
              disabled={generating || staged.length === 0 || !aiConfigured}
              title={aiConfigured ? ui.generateCommitTitle : aiNotConfigured}
              aria-busy={generating}
              className={`btn-agent -mr-2 ${generating ? 'is-generating' : ''}`}
            >
              <WandSparkles size={14} className="shrink-0" aria-hidden />
              {generating ? ui.generatingCommit : ui.generateCommit}
            </button>
          </div>
          {currentRepoPath && <CommitIdentityNotice repoPath={currentRepoPath} />}
          {aiError && (
            <div className="flex items-start gap-2 rounded-md border border-danger-red/30 bg-danger-red-soft px-2.5 py-2 text-caption text-danger-red" role="alert">
              <span className="flex-1">{aiError}</span>
              <button type="button" className="underline" onClick={() => setAiError(null)} aria-label={t.dismissAiError}>
                {t.close}
              </button>
            </div>
          )}

          {/* Summary, description and the AI action share one bordered object so
              the panel reads as a single composer instead of three stacked boxes.
              `.field` supplies the system border, hover and focus-within ring; the
              children stay transparent and borderless inside it. The description
              starts at one line (h-10) and grows into the free space: sized by
              its default two rows, it pushed the commit button off the bottom
              edge whenever the summary wrapped or the hint showed. */}
          <div
            className={`field commit-box flex shrink-0 grow basis-auto flex-col p-0 ${
              generating ? 'is-generating border-command-blue ring-[3px] ring-command-blue-soft' : ''
            }`}
          >
            <label htmlFor={summaryId} className="sr-only">
              {t.commitSummary}
            </label>
            <div className="relative shrink-0">
            <textarea
              id={summaryId}
              placeholder={
                generating
                  ? t.generatingWithAgent
                  : canConcludeMerge
                    ? t.summaryOptionalMerge
                    : t.summaryRequired
              }
              aria-label={t.commitSummary}
              value={summary}
              onChange={(e) => setSummary(e.target.value.replace(/\r?\n/g, ' '))}
              onKeyDown={(e) => {
                // The commit summary is conventionally a single logical line —
                // Enter shouldn't insert a line break into it.
                if (e.key === 'Enter') e.preventDefault()
              }}
              disabled={generating}
              rows={1}
              className="max-h-24 w-full shrink-0 resize-none border-0 bg-transparent pt-2.5 pb-0.5 pr-14 pl-3 text-body font-semibold text-primary-text outline-none [field-sizing:content] placeholder:text-tertiary-text disabled:opacity-60"
            />
            {summary.length > 0 && (
              <span
                className={`pointer-events-none absolute top-3 right-3 text-caption tabular-nums ${summary.length > SUMMARY_SOFT_LIMIT ? 'text-attention-orange' : 'text-tertiary-text'}`}
                aria-label={t.summaryCounterAria(summary.length, SUMMARY_SOFT_LIMIT)}
                title={summary.length > SUMMARY_SOFT_LIMIT ? t.summaryTooLong : undefined}
              >
                {summary.length}/{SUMMARY_SOFT_LIMIT}
              </span>
            )}
            </div>

            <textarea
              placeholder={t.descriptionPlaceholder}
              aria-label={t.commitDescription}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={generating}
              className="h-10 w-full shrink-0 grow basis-auto resize-none border-0 bg-transparent px-3 py-2.5 text-body text-primary-text outline-none placeholder:text-tertiary-text disabled:opacity-60"
            />
          </div>

          {commitDisabledReason && (
            <p id={`${summaryId}-commit-hint`} className={commitDisabledReason === t.writeSummary ? 'sr-only' : 'shrink-0 text-caption text-tertiary-text'}>
              {commitDisabledReason}
            </p>
          )}

          <div className="flex shrink-0 items-center gap-px">
            <button
              type="button"
              onClick={() => void handleCommit()}
              disabled={commitButtonDisabled}
              aria-describedby={commitDisabledReason ? `${summaryId}-commit-hint` : undefined}
              aria-busy={committing || undefined}
              className={`btn-primary min-w-0 flex-1 justify-center overflow-hidden ${log.length > 0 ? 'rounded-r-none active:scale-100' : ''} ${
                committing ? 'btn-commit-working' : justCommitted ? 'btn-commit-done' : ''
              }`}
            >
              {committing ? (
                <>
                  <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden />
                  <span className="truncate">{commitLabel}</span>
                </>
              ) : justCommitted ? (
                <>
                  <span className="commit-done-check" aria-hidden>
                    <Check size={12} strokeWidth={3} />
                  </span>
                  <span className="truncate">{commitLabel}</span>
                </>
              ) : (
                <>
                  <GitCommitHorizontal size={14} className="shrink-0" aria-hidden />
                  <span className="truncate">{commitLabel}</span>
                </>
              )}
            </button>
            {log.length > 0 && (
              <LastCommitMenu
                disabled={isBusy || committing}
                muted={commitButtonDisabled}
                onUndo={() => setConfirm({ type: 'undo' })}
                onAmend={() => setConfirm({ type: 'amend' })}
              />
            )}
          </div>
        </div>
      </div>

      {!narrow && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t.resizeChangesPanel}
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={MAX_SIDEBAR_WIDTH}
          aria-valuenow={sidebarWidth}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
          tabIndex={0}
          onPointerDown={handleResizeStart}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault()
              setSidebarWidth((w) => Math.max(MIN_SIDEBAR_WIDTH, w - 16))
            } else if (e.key === 'ArrowRight') {
              e.preventDefault()
              setSidebarWidth((w) => Math.min(MAX_SIDEBAR_WIDTH, w + 16))
            }
          }}
          className="touch-none w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue"
        />
      )}

      <div className={`work-pane ${narrow && !showFileDetail ? 'hidden' : 'flex'}`}>
        {narrow && selectedFile && (
          <button
            type="button"
            onClick={() => clearSelectedFile()}
            className="flex h-10 shrink-0 items-center gap-2 border-b border-default-border px-3 text-body text-secondary-text hover:bg-hover-overlay hover:text-primary-text"
            aria-label={t.backToFileList}
          >
            <ArrowLeft size={16} aria-hidden /> {t.files}
          </button>
        )}
        {totalCount > 0 && selectedFile && diffText && !(selectedFile.conflicted && conflictContent !== null) && (
          <div className="flex shrink-0 items-center gap-2.5 px-4 py-3">
            {selectedEntry && <StatusBadge code={statusCode(selectedEntry, Boolean(selectedFile.staged))} />}
            <span className="flex min-w-0 flex-1 items-baseline gap-2" title={selectedFile.path}>
              <span className="max-w-full shrink-0 truncate text-body font-semibold text-primary-text">{splitPath(selectedFile.path).name}</span>
              <span className="min-w-0 truncate text-caption text-tertiary-text">{splitPath(selectedFile.path).dir}</span>
            </span>
            {selectedStat && <LineStat stat={selectedStat} />}
            <button
              type="button"
              onClick={() => void explainDiff(selectedFile.path, diffText)}
              disabled={!aiConfigured || aiBusy}
              title={aiConfigured ? ui.explainDiff : aiNotConfigured}
              aria-label={aiConfigured ? ui.explainDiffAria(selectedFile.path) : aiNotConfigured}
              className="btn-secondary h-7 shrink-0 gap-1.5 px-2 text-caption disabled:opacity-40"
            >
              <Sparkles size={13} aria-hidden />
              {ui.explainDiff}
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto">
          {selectedFile?.conflicted && conflictContent !== null ? (
            <ConflictResolver path={selectedFile.path} content={conflictContent} />
          ) : totalCount === 0 ? (
            cleanTree
          ) : selectedFile && !diffText ? null : !selectedFile ? (
            <EmptyState icon={FileDiff} tone="command" title={t.reviewTitle} hint={t.reviewHint} className="h-full justify-center p-6">
              {flatEntries.length > 0 && (
                <button type="button" onClick={() => selectFlat(0)} className="btn-secondary mt-3">
                  <FileDiff size={14} aria-hidden />
                  {t.reviewFirst}
                </button>
              )}
            </EmptyState>
          ) : (
            <DiffViewer
              diffText={diffText}
              raw={selectedIsUntracked}
              hunkMode={hunkMode}
              hunkActionsDisabled={isHunkBusy}
              onStageHunk={(index) => selectedFile && void applyHunk(selectedFile.path, index, 'stage')}
              onUnstageHunk={(index) => selectedFile && void applyHunk(selectedFile.path, index, 'unstage')}
              onDiscardHunk={(index) => selectedFile && void applyHunk(selectedFile.path, index, 'discard')}
            />
          )}
        </div>
      </div>

      <ProtectedBranchDialog
        block={protectedBlock}
        existingBranches={branches.map((b) => b.name)}
        onCancel={() => setProtectedBlock(null)}
        onCreateBranch={(name) => {
          setProtectedBlock(null)
          // checkout -b keeps the working tree and the index: the staged files
          // and the message typed so far are all still there on the new branch.
          void createBranch(name, true)
        }}
      />
      <SensitiveFilesDialog
        findings={sensitiveFindings?.list ?? null}
        mode={sensitiveCheckMode}
        onCancel={() => setSensitiveFindings(null)}
        onUnstage={(split) => {
          setSensitiveFindings(null)
          void unstageSensitive(split)
        }}
        onIgnore={(split) => {
          setSensitiveFindings(null)
          void ignoreSensitive(split)
        }}
        onCommitAnyway={() => {
          setSensitiveFindings(null)
          void (sensitiveFindings?.amend ? handleAmend : handleCommit)({ skipSensitiveCheck: true })
        }}
        onOpenSettings={() => {
          setSensitiveFindings(null)
          openSettings('security')
        }}
      />
      <ConfirmDialog
        open={confirm?.type === 'abort'}
        title={sequenceOperation ? t.abortOperationTitle(sequenceOperation) : t.abortMergeTitle}
        message={t.abortMergeMessage}
        confirmLabel={sequenceOperation ? t.abortOperation : t.abortMerge}
        danger
        onCancel={() => setConfirm(null)}
        onConfirm={() => void runConfirmed()}
      />
      <ConfirmDialog
        open={confirm?.type === 'discard'}
        title={
          confirm?.type === 'discard' && confirm.paths.length > 1
            ? t.discardManyTitle(confirm.paths.length)
            : t.discardTitle
        }
        message={confirm?.type === 'discard' ? discardMessage(confirm.paths) : ''}
        confirmLabel={t.discard}
        danger
        onCancel={() => setConfirm(null)}
        onConfirm={() => void runConfirmed()}
      />

      <ConfirmDialog
        open={confirm?.type === 'undo'}
        title={t.undoTitle}
        message={status?.upstream && status.ahead === 0 ? t.undoPublishedMessage : t.undoMessage}
        confirmLabel={t.undoConfirm}
        danger={Boolean(status?.upstream && status.ahead === 0)}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void runConfirmed()}
      />
      <ConfirmDialog
        open={confirm?.type === 'amend'}
        title={t.amendTitle}
        message={status?.upstream && status.ahead === 0 ? t.amendPublishedMessage : t.amendMessage}
        confirmLabel={t.amendConfirm}
        danger={Boolean(status?.upstream && status.ahead === 0)}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void runConfirmed()}
      />
      <CaseCollisionDialog
        collision={caseDialog}
        onCancel={() => setCaseDialog(null)}
        onConfirm={(keepPath, source) => {
          setCaseDialog(null)
          void resolveCaseCollision(keepPath, source).then((done) => {
            if (done) setLiveMessage(t.caseResolved(keepPath))
          })
        }}
      />
      <FileContextMenu
        open={contextMenu !== null}
        x={contextMenu?.x ?? 0}
        y={contextMenu?.y ?? 0}
        target={contextMenu?.target ?? null}
        fullPath={contextMenu?.fullPath ?? null}
        fileExists={contextMenu?.fileExists ?? false}
        onClose={() => setContextMenu(null)}
        onDiscard={(path) => requestDiscard(path)}
        onIgnore={(patterns, paths, stopTracking) => void ignorePatterns(patterns, paths, stopTracking)}
        onCopy={(text) => void handleCopyPath(text)}
        onShowInExplorer={(path) => void handleShowInExplorer(path)}
        onOpenDefault={(path) => void handleOpenDefault(path)}
        onShowTimeline={(path) => useRepoStore.getState().openFileInsight(path)}
      />
    </div>
  )
}

export default ChangesView
