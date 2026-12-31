import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronDown,
  DownloadCloud,
  FolderGit2,
  GitBranch,
  GitMerge,
  Loader2,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  UploadCloud
} from 'lucide-react'
import { basename, displayFolder } from '../lib/path'
import DeleteBranchDialog from './DeleteBranchDialog'
import { sanitizeBranchInput, validateBranchName } from '../lib/branchName'
import { leaveCopy } from '../lib/leaveCopy'
import { useClickOutside } from '../lib/useClickOutside'
import { useMenuKeyboard } from '../lib/useMenuKeyboard'
import { NARROW_LAYOUT_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import { useRepoStore } from '../store/repoStore'
import ConfirmDialog, { PromptDialog } from './ConfirmDialog'
import Github from './icons/Github'
import { useT } from '../lib/i18n'
import type { Messages } from '../../../shared/i18n'
import PublishRepositoryDialog from './PublishRepositoryDialog'
import UpstreamSyncCard from './UpstreamSyncCard'

function timeAgo(t: Messages['topBar'], timestamp: number | null): string {
  if (!timestamp) return t.neverFetched
  const seconds = Math.floor((Date.now() - timestamp) / 1000)
  if (seconds < 60) return t.justNow
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t.minutesAgo(minutes)
  const hours = Math.floor(minutes / 60)
  return t.hoursAgo(hours)
}

const STATUS_TRIGGER =
  'flex h-[46px] items-center gap-3 px-4 text-left transition-[background-color,transform] duration-100 hover:bg-hover-overlay active:bg-primary-text/15 aria-expanded:bg-transparent disabled:opacity-40'
const CHEVRON = 'ml-1 shrink-0 text-tertiary-text transition-transform duration-200'
// Portaled to document.body (see RepoCard/BranchCard) and positioned via
// inline style rather than being an absolute descendant of the trigger —
// the header row needs overflow-x-auto for narrow layouts, and per the CSS
// overflow spec, setting only overflow-x forces the used value of
// overflow-y to 'auto' as well (even when overflow-y is left at its default
// 'visible'), turning the header into a clipped scroll container. An
// absolutely-positioned menu nested inside it would get clipped/scrolled
// along with it instead of hanging freely from the bar.
const MENU_PANEL =
  'status-menu fixed z-30 max-h-80 overflow-y-auto p-1.5'
const ROW_ICON =
  'rounded-sm p-1.5 text-tertiary-text transition-[background-color,transform] duration-100 hover:bg-hover-overlay hover:text-primary-text active:scale-90'
const MENU_ITEM =
  'flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-body text-primary-text transition-[background-color,transform] duration-100 hover:bg-hover-overlay focus-visible:bg-hover-overlay focus-visible:outline-none active:scale-[0.98] active:bg-primary-text/15'

/** Widest a list gets, and the least of it the bar must cover for the list to end where the bar does. */
const LIST_WIDTH = 360
const LIST_MIN_COVER = 300
/** .status-menu.is-leaving's animation in global.css. */
const LIST_LEAVE_MS = 200

interface ListPlace {
  style: CSSProperties
  /** It reaches the bar's right end: that corner of the bar is square while it is open. */
  toBarEnd: boolean
}

/** Hangs a list from the bar, under its own part of it: the two edges meet, so they read as one piece. */
function hangFromBar(trigger: HTMLElement, fixedWidth: boolean): ListPlace {
  const part = trigger.getBoundingClientRect()
  const bar = (trigger.closest('.status-cluster') ?? trigger).getBoundingClientRect()
  // The first part starts at the bar's own edge, border included.
  const left = part.left - bar.left < 2 ? bar.left : part.left
  const cover = bar.right - left
  const width = cover >= LIST_MIN_COVER ? Math.min(cover, LIST_WIDTH) : LIST_WIDTH
  return {
    style: {
      // Over the bar's last pixel, where high contrast draws its border.
      top: bar.bottom - 1,
      left,
      ...(fixedWidth ? { width } : { minWidth: Math.max(part.right - left, 200), maxWidth: LIST_WIDTH }),
      ...(fixedWidth && width > cover ? { borderTopRightRadius: 'var(--radius-lg)' } : {})
    },
    toBarEnd: fixedWidth && cover - width < 12
  }
}

/** Where an open list hangs; it follows the bar when the window or the bar changes size, and slides back into it on closing. */
function useListPlace(
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
  open: boolean,
  fixedWidth: boolean
): [ListPlace | null, () => void] {
  const [place, setPlace] = useState<ListPlace | null>(null)
  const measure = useCallback(() => {
    if (triggerRef.current) setPlace(hangFromBar(triggerRef.current, fixedWidth))
  }, [triggerRef, fixedWidth])
  useEffect(() => {
    const bar = triggerRef.current?.closest('.status-cluster')
    if (!open || !bar) return
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    observer.observe(document.body)
    return () => observer.disconnect()
  }, [open, measure, triggerRef])
  useLayoutEffect(() => {
    const list = open ? menuRef.current : null
    if (list) return () => leaveCopy(list, LIST_LEAVE_MS)
  }, [open, menuRef])
  return [place, measure]
}

/** Paths from the recents list and from a dialog may differ in slashes/case. */
function samePath(a: string | null, b: string | null): boolean {
  if (!a || !b) return false
  const norm = (p: string): string => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** The last two folders of a path, enough to tell worktrees apart in a narrow menu. */
function shortFolder(path: string): string {
  const shown = displayFolder(path)
  const sep = shown.includes('\\') ? '\\' : '/'
  const parts = shown.split(sep).filter(Boolean)
  return parts.length > 2 ? `…${sep}${parts.slice(-2).join(sep)}` : shown
}

function RepoCard({ compact }: { compact: boolean }): JSX.Element {
  const repoPath = useRepoStore((s) => s.currentRepoPath)
  const recentRepos = useRepoStore((s) => s.recentRepos)
  const openRepository = useRepoStore((s) => s.openRepository)
  const leaveView = useRepoStore((s) => s.leaveView)
  const t = useT().topBar
  const [repoFilter, setRepoFilter] = useState('')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [place, measurePlace] = useListPlace(triggerRef, menuRef, open, false)
  const close = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus()
  }, [])
  // Closed, it must not take the focus from whoever is typing.
  useClickOutside([ref, menuRef], () => {
    if (open) close()
  })
  useMenuKeyboard(menuRef, open, close)

  const name = repoPath ? basename(repoPath) : ''

  function toggle(): void {
    if (!open) measurePlace()
    setOpen((v) => !v)
  }

  return (
    <div className="relative shrink-0" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className={`${STATUS_TRIGGER} ${compact ? 'max-w-[140px]' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={compact ? t.currentRepoAria(name) : undefined}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            toggle()
          }
        }}
      >
        <FolderGit2 size={16} className="shrink-0 text-secondary-text" aria-hidden />
        {compact ? (
          <span title={name} className="truncate text-body font-medium text-primary-text">{name}</span>
        ) : (
          <span className="flex flex-col gap-0.5 leading-tight">
            <span className="text-label uppercase tracking-wide text-tertiary-text">{t.currentRepo}</span>
            <span title={name} className="max-w-48 truncate text-body font-medium text-primary-text">{name}</span>
          </span>
        )}
        <ChevronDown size={14} className={`${CHEVRON} ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open &&
        place &&
        createPortal(
          <div ref={menuRef} role="menu" style={place.style} className={MENU_PANEL}>
            {recentRepos.length > 8 && (
              <input
                type="search"
                value={repoFilter}
                onChange={(e) => setRepoFilter(e.target.value)}
                placeholder={t.filterReposPlaceholder}
                aria-label={t.filterRepos}
                className="field mb-1.5 w-full py-1.5"
              />
            )}
            {recentRepos
              .filter((repo) => !repoFilter.trim() || repo.name.toLowerCase().includes(repoFilter.trim().toLowerCase()))
              .map((repo) => {
                const isCurrent = samePath(repo.path, repoPath)
                return (
                  <button
                    key={repo.path}
                    type="button"
                    role="menuitem"
                    className={MENU_ITEM}
                    title={repo.missing ? t.folderMissing(repo.path) : repo.path}
                    disabled={repo.missing}
                    onClick={() => {
                      setOpen(false)
                      if (!isCurrent) leaveView(() => openRepository(repo.path))
                    }}
                  >
                    <span className={`truncate ${isCurrent ? 'font-semibold' : ''} ${repo.missing ? 'opacity-50' : ''}`}>{repo.name}</span>
                    {isCurrent && <Check size={14} className="ml-auto shrink-0 text-command-blue" aria-label={t.currentMarker} />}
                  </button>
                )
              })}
          </div>,
          document.body
        )}
    </div>
  )
}

function BranchCard({ compact }: { compact: boolean }): JSX.Element {
  const branches = useRepoStore((s) => s.branches)
  const remoteBranches = useRepoStore((s) => s.remoteBranches)
  const status = useRepoStore((s) => s.status)
  const isBusy = useRepoStore((s) => s.isBusy)
  const switchBranch = useRepoStore((s) => s.switchBranch)
  const createBranch = useRepoStore((s) => s.createBranch)
  const mergeBranch = useRepoStore((s) => s.mergeBranch)
  const checkoutRemoteBranch = useRepoStore((s) => s.checkoutRemoteBranch)
  const deleteBranch = useRepoStore((s) => s.deleteBranch)
  const deleteCheckedBranch = useRepoStore((s) => s.deleteCheckedBranch)
  const repoPath = useRepoStore((s) => s.currentRepoPath)
  const renameBranch = useRepoStore((s) => s.renameBranch)
  const openWorktree = useRepoStore((s) => s.openWorktree)
  const [open, setOpen] = useState(false)
  const t = useT().topBar
  const [mergeTarget, setMergeTarget] = useState<string | null>(null)
  const [newBranchOpen, setNewBranchOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<string | null>(null)
  // The checked delete (compared with main) comes first; deleteTarget is git's
  // own -d / -D flow, kept as the fallback when that comparison cannot run.
  const [checkTarget, setCheckTarget] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; force: boolean } | null>(null)
  const [filter, setFilter] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [place, measurePlace] = useListPlace(triggerRef, menuRef, open, true)
  const close = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus()
  }, [])
  // Closed, it must not take the focus from whoever is typing.
  useClickOutside([ref, menuRef], () => {
    if (open) close()
  })
  useMenuKeyboard(menuRef, open, close)

  const { detachedHead } = useT().tools
  const currentBranch = branches.find((b) => b.isCurrent)?.name ?? (status ? (status.branch ?? detachedHead) : '—')
  const query = filter.trim().toLowerCase()
  const visibleLocal = query ? branches.filter((b) => b.name.toLowerCase().includes(query)) : branches
  const visibleRemote = query ? remoteBranches.filter((b) => b.toLowerCase().includes(query)) : remoteBranches
  // The filter only earns its space once the list stops fitting at a glance.
  const showFilter = branches.length + remoteBranches.length > 6

  function toggle(): void {
    if (!open) measurePlace()
    setFilter('')
    setOpen((v) => !v)
  }

  function handleNewBranch(): void {
    setOpen(false)
    setNewBranchOpen(true)
  }

  function requestMerge(name: string): void {
    setOpen(false)
    setMergeTarget(name)
  }

  function requestRename(name: string): void {
    setOpen(false)
    setRenameTarget(name)
  }

  function requestDelete(name: string): void {
    setOpen(false)
    setCheckTarget(name)
  }

  return (
    <div className="relative shrink-0" ref={ref} data-list-to-bar-end={(open && place?.toBarEnd) || undefined}>
      <button
        ref={triggerRef}
        type="button"
        className={`${STATUS_TRIGGER} ${compact ? 'max-w-[140px]' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={compact ? t.currentBranchAria(currentBranch) : undefined}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            toggle()
          }
        }}
        disabled={isBusy}
      >
        <GitBranch size={16} className="shrink-0 text-secondary-text" aria-hidden />
        {compact ? (
          <span title={currentBranch} className="truncate text-body font-medium text-primary-text">
            {currentBranch}
          </span>
        ) : (
          <span className="flex flex-col gap-0.5 leading-tight">
            <span className="text-label uppercase tracking-wide text-tertiary-text">{t.currentBranch}</span>
            <span title={currentBranch} className="max-w-60 truncate text-body font-medium text-primary-text">
              {currentBranch}
            </span>
          </span>
        )}
        <ChevronDown size={14} className={`${CHEVRON} ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={place.style}
            className={MENU_PANEL}
          >
            <button type="button" role="menuitem" className={`${MENU_ITEM} text-command-blue`} onClick={handleNewBranch}>
              <Plus size={14} aria-hidden /> {t.newBranch}
            </button>
            {showFilter && (
              <input
                type="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={t.filterBranchesPlaceholder}
                aria-label={t.filterBranches}
                className="field mt-1.5 w-full py-1.5"
              />
            )}
            <hr className="my-1.5 h-px border-0 bg-default-border" />
            {visibleLocal.length === 0 && visibleRemote.length === 0 && (
              <p className="px-2.5 py-1.5 text-caption text-tertiary-text">{t.noBranchFound}</p>
            )}
            {visibleLocal.map((branch) => (
              <div key={branch.name} className="flex items-center">
                <button
                  type="button"
                  role="menuitem"
                  className={`${MENU_ITEM} min-w-0 flex-1`}
                  title={
                    branch.worktreePath
                      ? branch.worktreeMissing
                        ? t.worktreeGoneTitle(branch.name, displayFolder(branch.worktreePath))
                        : t.openWorktreeTitle(branch.name, displayFolder(branch.worktreePath))
                      : branch.name
                  }
                  onClick={() => {
                    setOpen(false)
                    if (branch.isCurrent) return
                    // Checked out in another folder: git would refuse the switch,
                    // so open that folder instead. A worktree whose folder is gone
                    // goes through the switch, whose refusal offers the prune.
                    if (branch.worktreePath && !branch.worktreeMissing) void openWorktree(branch.worktreePath)
                    else void switchBranch(branch.name)
                  }}
                >
                  {branch.isCurrent ? (
                    <>
                      <span className="truncate font-semibold">{branch.name}</span>
                      <Check size={14} className="ml-auto shrink-0 text-command-blue" aria-label={t.currentMarker} />
                    </>
                  ) : branch.worktreePath ? (
                    <>
                      <span className="flex min-w-0 flex-col gap-0.5 leading-tight">
                        <span className="truncate">{branch.name}</span>
                        <span className="flex min-w-0 items-center gap-1 text-caption text-tertiary-text">
                          <FolderGit2 size={12} className="shrink-0" aria-hidden />
                          <span className="truncate">
                            {branch.worktreeMissing ? t.worktreeFolderGone : shortFolder(branch.worktreePath)}
                          </span>
                        </span>
                      </span>
                      <span
                        className={`ml-auto shrink-0 rounded-sm border px-1.5 text-label leading-4 ${
                          branch.worktreeMissing
                            ? 'border-warning-amber/30 text-warning-amber'
                            : 'border-command-blue/30 text-command-blue'
                        }`}
                      >
                        {t.worktreeBadge}
                      </span>
                    </>
                  ) : (
                    <span className="truncate">{branch.name}</span>
                  )}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={ROW_ICON}
                  title={t.renameBranchAria(branch.name)}
                  aria-label={t.renameBranchAria(branch.name)}
                  onClick={() => requestRename(branch.name)}
                >
                  <Pencil size={14} aria-hidden />
                </button>
                {!branch.isCurrent && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={ROW_ICON}
                      title={t.mergeIntoCurrentAria(branch.name)}
                      aria-label={t.mergeIntoCurrentAria(branch.name)}
                      onClick={() => requestMerge(branch.name)}
                    >
                      <GitMerge size={14} aria-hidden />
                    </button>
                    {/* git refuses to delete a branch checked out in another worktree;
                        the spacer keeps this row's icons in line with the others. */}
                    {branch.worktreePath && <span className="w-[26px] shrink-0" aria-hidden />}
                    {!branch.worktreePath && (
                      <button
                        type="button"
                        role="menuitem"
                        className={`${ROW_ICON} hover:text-danger-red`}
                        title={t.deleteBranchAria(branch.name)}
                        aria-label={t.deleteBranchAria(branch.name)}
                        onClick={() => requestDelete(branch.name)}
                      >
                        <Trash2 size={14} aria-hidden />
                      </button>
                    )}
                  </>
                )}
              </div>
            ))}
            {visibleRemote.length > 0 && (
              <>
                <div className="mt-2 px-2.5 pb-1 text-label uppercase tracking-wide text-tertiary-text">{t.remotes}</div>
                {visibleRemote.map((remote) => (
                  <button
                    key={remote}
                    type="button"
                    role="menuitem"
                    className={MENU_ITEM}
                    title={t.checkoutRemoteTitle(remote.slice(remote.indexOf('/') + 1), remote)}
                    onClick={() => {
                      setOpen(false)
                      void checkoutRemoteBranch(remote)
                    }}
                  >
                    <DownloadCloud size={14} className="shrink-0 text-tertiary-text" aria-hidden />
                    <span className="truncate">{remote}</span>
                  </button>
                ))}
              </>
            )}
          </div>,
          document.body
        )}
      <ConfirmDialog
        open={mergeTarget !== null}
        title={t.mergeTitle}
        message={mergeTarget ? t.mergeMessage(mergeTarget, currentBranch) : ''}
        confirmLabel={t.mergeConfirm}
        onCancel={() => setMergeTarget(null)}
        onConfirm={() => {
          const name = mergeTarget
          setMergeTarget(null)
          if (name) void mergeBranch(name)
        }}
      />
      <DeleteBranchDialog
        name={checkTarget}
        repoPath={repoPath}
        onCancel={() => setCheckTarget(null)}
        onDelete={(name, tip, remoteTip) => {
          setCheckTarget(null)
          void deleteCheckedBranch(name, tip, remoteTip)
        }}
        onFallback={(name) => {
          setCheckTarget(null)
          setDeleteTarget({ name, force: false })
        }}
      />
      <ConfirmDialog
        open={deleteTarget !== null}
        danger
        title={deleteTarget?.force ? t.deleteForceTitle : t.deleteTitle}
        message={
          !deleteTarget
            ? ''
            : deleteTarget.force
              ? t.deleteForceMessage(deleteTarget.name)
              : t.deleteMessage(deleteTarget.name)
        }
        confirmLabel={deleteTarget?.force ? t.deleteForceConfirm : t.deleteConfirm}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget
          setDeleteTarget(null)
          if (!target) return
          void deleteBranch(target.name, target.force).then((done) => {
            // git refused the safe delete: ask once more, now spelling out the loss.
            if (!done) setDeleteTarget({ name: target.name, force: true })
          })
        }}
      />
      <PromptDialog
        open={newBranchOpen}
        title={t.newBranch}
        label={t.branchName}
        placeholder="feature/…"
        confirmLabel={t.createBranch}
        transform={sanitizeBranchInput}
        validate={(name) => validateBranchName(name, branches.map((b) => b.name))}
        onCancel={() => {
          setNewBranchOpen(false)
          triggerRef.current?.focus()
        }}
        onConfirm={(name) => {
          setNewBranchOpen(false)
          void createBranch(name, true)
        }}
      />
      <PromptDialog
        open={renameTarget !== null}
        title={t.renameTitle}
        message={renameTarget ? t.renameMessage(renameTarget) : undefined}
        label={t.newName}
        initialValue={renameTarget ?? ''}
        confirmLabel={t.renameConfirm}
        transform={sanitizeBranchInput}
        validate={(name) =>
          name === renameTarget
            ? t.renameSameName
            : validateBranchName(
                name,
                branches.map((b) => b.name).filter((b) => b !== renameTarget)
              )
        }
        onCancel={() => setRenameTarget(null)}
        onConfirm={(name) => {
          const oldName = renameTarget
          setRenameTarget(null)
          if (oldName) void renameBranch(oldName, name)
        }}
      />
    </div>
  )
}

function SyncCard({ compact }: { compact: boolean }): JSX.Element {
  const status = useRepoStore((s) => s.status)
  const isBusy = useRepoStore((s) => s.isBusy)
  const lastFetchedAt = useRepoStore((s) => s.lastFetchedAt)
  const sync = useRepoStore((s) => s.sync)
  const forcePushPrompt = useRepoStore((s) => s.forcePushPrompt)
  const forcePush = useRepoStore((s) => s.forcePush)
  const dismissForcePush = useRepoStore((s) => s.dismissForcePush)
  const currentRepoPath = useRepoStore((s) => s.currentRepoPath)
  const t = useT().topBar
  const tp = useT().publish
  const [publishOpen, setPublishOpen] = useState(false)
  // Without an upstream, "publish" means two different things: with an origin
  // it pushes the branch; without one there is nowhere to push, so it creates
  // the repository on GitHub first. Looked up only while there's no upstream.
  const [hasOrigin, setHasOrigin] = useState(true)
  const noUpstream = Boolean(status && !status.upstream)
  const checkOrigin = useCallback(async (): Promise<boolean> => {
    if (!currentRepoPath) return true
    const found = Boolean(await window.api.git.remoteUrl(currentRepoPath).catch(() => 'unknown'))
    setHasOrigin(found)
    return found
  }, [currentRepoPath])
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- asks main over IPC whether an origin exists once the branch has no upstream
    if (noUpstream) void checkOrigin()
  }, [noUpstream, checkOrigin])
  const needsRepository = noUpstream && !hasOrigin
  // "Create and publish" from the start screen lands here with the repo open.
  const publishPrompt = useRepoStore((s) => s.publishPrompt)
  const clearPublishPrompt = useRepoStore((s) => s.clearPublishPrompt)
  useEffect(() => {
    if (!publishPrompt || !currentRepoPath) return
    clearPublishPrompt()
    // oxlint-disable-next-line react/set-state-in-effect -- opens the publish dialog the start screen asked for, then clears the request
    setPublishOpen(true)
  }, [publishPrompt, currentRepoPath, clearPublishPrompt])
  // Re-checked on click and when the dialog closes: an origin added outside
  // the app, or by a publish whose push failed, turns this into "Publish branch".
  async function onActivate(): Promise<void> {
    if (needsRepository && !(await checkOrigin())) setPublishOpen(true)
    else void sync()
  }
  function closePublish(): void {
    setPublishOpen(false)
    void checkOrigin()
  }

  const forcePushDialog = (
    <ConfirmDialog
      open={forcePushPrompt !== null}
      danger
      title={t.forcePushTitle}
      message={forcePushPrompt ? t.forcePushMessage(forcePushPrompt.branch) : ''}
      confirmLabel={t.forcePushConfirm}
      onCancel={dismissForcePush}
      onConfirm={() => void forcePush()}
    />
  )

  let icon = <RefreshCw size={16} className="text-secondary-text" aria-hidden />
  let label = t.fetchOrigin
  let subtitle = timeAgo(t, lastFetchedAt)
  // The segment takes the tint of a pending step, so it reads from any tab.
  let tone: 'idle' | 'command' | 'warning' = 'idle'

  if (needsRepository) {
    icon = <Github size={16} className="text-command-blue" />
    label = tp.topBarLabel
    subtitle = tp.topBarHint
    tone = 'command'
  } else if (status && !status.upstream) {
    icon = <UploadCloud size={16} className="text-command-blue" aria-hidden />
    label = t.publishBranch
    subtitle = t.notPublished
    tone = 'command'
  } else if (status && status.behind > 0 && status.ahead > 0) {
    icon = <RefreshCw size={16} className="text-warning-amber" aria-hidden />
    label = t.syncDiverged(status.behind, status.ahead)
    subtitle = t.divergedFromRemote
    tone = 'warning'
  } else if (status && status.behind > 0) {
    icon = <DownloadCloud size={16} className="text-warning-amber" aria-hidden />
    label = t.pullOrigin(status.behind)
    subtitle = t.commitsBehind(status.behind)
    tone = 'warning'
  } else if (status && status.ahead > 0) {
    icon = <UploadCloud size={16} className="text-command-blue" aria-hidden />
    label = t.pushOrigin(status.ahead)
    subtitle = t.commitsAhead(status.ahead)
    tone = 'command'
  }

  if (isBusy) icon = <Loader2 size={16} className="animate-spin text-secondary-text" aria-hidden />

  if (compact) {
    return (
      <>
      {forcePushDialog}
      <PublishRepositoryDialog open={publishOpen} onClose={closePublish} />
      <button
        type="button"
        className="flex h-[46px] w-[46px] items-center justify-center text-secondary-text transition-[background-color,transform] duration-100 hover:bg-hover-overlay hover:text-primary-text disabled:opacity-40"
        onClick={() => void onActivate()}
        disabled={isBusy}
        title={`${label} — ${subtitle}`}
        aria-label={`${label}. ${subtitle}`}
      >
        {icon}
      </button>
      </>
    )
  }

  return (
    <>
    {forcePushDialog}
    <PublishRepositoryDialog open={publishOpen} onClose={closePublish} />
    <button type="button" className={`${STATUS_TRIGGER} sync-trigger`} data-tone={tone} onClick={() => void onActivate()} disabled={isBusy}>
      {icon}
      <span className="flex flex-col items-start gap-0.5 leading-tight">
        <span className="text-body font-medium text-primary-text">{label}</span>
        <span className="text-label font-normal text-secondary-text">{subtitle}</span>
      </span>
    </button>
    </>
  )
}

const MAX_BLOCKING_FILES_SHOWN = 8

// Mounted once for the whole repo screen: any switch (menu, PR flow, post-merge
// action) can be refused by git because of local changes.
function SwitchBlockedDialog(): JSX.Element {
  const switchBlocked = useRepoStore((s) => s.switchBlocked)
  const changeCount = useRepoStore((s) => s.status?.entries.length ?? 0)
  const stashAndSwitch = useRepoStore((s) => s.stashAndSwitch)
  const cancelBlockedSwitch = useRepoStore((s) => s.cancelBlockedSwitch)
  const t = useT().topBar
  const files = switchBlocked?.files ?? []
  const shown = files.slice(0, MAX_BLOCKING_FILES_SHOWN)

  return (
    <ConfirmDialog
      open={switchBlocked !== null}
      title={t.switchBlockedTitle}
      message={switchBlocked ? t.switchBlockedMessage(switchBlocked.from, switchBlocked.target) : ''}
      // Fixed and short: a long branch name would wrap inside the 34px button.
      confirmLabel={t.stashAndSwitch}
      onCancel={cancelBlockedSwitch}
      onConfirm={() => void stashAndSwitch()}
    >
      <ul className="mt-3 max-h-48 overflow-y-auto rounded-md border border-default-border bg-midnight-base px-3 py-2 font-mono text-caption text-secondary-text">
        {shown.map((file) => (
          <li key={file} className="truncate" title={file}>
            {file}
          </li>
        ))}
        {files.length > shown.length && (
          <li className="font-sans text-tertiary-text">{t.switchBlockedMore(files.length - shown.length)}</li>
        )}
      </ul>
      {switchBlocked && (
        <p className="mt-3 text-caption text-tertiary-text">
          {t.switchBlockedNote(switchBlocked.from, Math.max(changeCount, files.length))}
        </p>
      )}
    </ConfirmDialog>
  )
}

// Mounted next to SwitchBlockedDialog: any switch can also be refused because
// the branch is checked out in another worktree of the same repository.
function WorktreeBlockedDialog(): JSX.Element {
  const blocked = useRepoStore((s) => s.worktreeBlocked)
  const openWorktree = useRepoStore((s) => s.openWorktree)
  const pruneWorktreesAndSwitch = useRepoStore((s) => s.pruneWorktreesAndSwitch)
  const dismiss = useRepoStore((s) => s.dismissWorktreeBlocked)
  const t = useT().topBar

  return (
    <ConfirmDialog
      open={blocked !== null}
      title={blocked?.missing ? t.worktreeGoneDialogTitle : t.worktreeDialogTitle}
      message={
        !blocked ? '' : blocked.missing ? t.worktreeGoneDialogMessage(blocked.target) : t.worktreeDialogMessage(blocked.target)
      }
      confirmLabel={blocked?.missing ? t.pruneAndSwitch : t.openWorktree}
      onCancel={dismiss}
      onConfirm={() => {
        if (!blocked) return
        if (blocked.missing) void pruneWorktreesAndSwitch(blocked.target)
        else void openWorktree(blocked.path)
      }}
    >
      {blocked && (
        <>
          <p
            className="mt-3 flex items-center gap-2 rounded-md border border-default-border bg-midnight-base px-3 py-2 font-mono text-caption text-secondary-text"
            title={displayFolder(blocked.path)}
          >
            <FolderGit2 size={14} className="shrink-0 text-tertiary-text" aria-hidden />
            <span className={`truncate ${blocked.missing ? 'line-through decoration-tertiary-text' : ''}`}>
              {displayFolder(blocked.path)}
            </span>
          </p>
          <p className="mt-3 text-caption text-tertiary-text">
            {blocked.missing ? t.worktreeGoneDialogNote : t.worktreeDialogNote}
          </p>
        </>
      )}
    </ConfirmDialog>
  )
}

interface Props {
  menuOpen: boolean
  onToggleMenu: () => void
}

function TopBar({ menuOpen, onToggleMenu }: Props): JSX.Element {
  const repoPath = useRepoStore((s) => s.currentRepoPath)
  const t = useT().topBar
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY)
  const menuLabel = menuOpen ? t.closeMenu : t.openMenu

  return (
    <>
      <header className="flex shrink-0 items-center gap-2 overflow-x-auto px-3 pb-2 pt-3">
        <button
          type="button"
          className="flex size-[46px] shrink-0 items-center justify-center rounded-lg text-secondary-text transition-[background-color,color,transform] duration-100 hover:bg-hover-overlay hover:text-primary-text active:scale-95"
          onClick={onToggleMenu}
          title={menuLabel}
          aria-label={menuLabel}
          aria-expanded={menuOpen}
        >
          <PanelLeft size={17} aria-hidden />
        </button>
        {/* Repo, branch and sync read as one cluster — the path from "which
            project" to "what state it is in" — instead of loose tiles. */}
        <div className="status-cluster" aria-label={t.repoBranchSync}>
          <RepoCard compact={narrow} />
          {/* Keyed: a dialog about a branch of one repository must not act on the next. */}
          <BranchCard key={repoPath} compact={narrow} />
          <SyncCard compact={narrow} />
          <UpstreamSyncCard compact={narrow} />
        </div>
      </header>
      <SwitchBlockedDialog />
      <WorktreeBlockedDialog />
    </>
  )
}

export default TopBar
