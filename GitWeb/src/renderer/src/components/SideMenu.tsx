import { useEffect, useRef } from 'react'
import {
  Archive,
  ArrowLeft,
  Clock,
  DownloadCloud,
  FileDiff,
  GitPullRequest,
  Inbox,
  LayoutDashboard,
  Settings2,
  Users,
  Workflow,
  type LucideIcon
} from 'lucide-react'
import { useT } from '../lib/i18n'
import { openSettings } from '../lib/openAiSettings'
import { useClickOutside } from '../lib/useClickOutside'
import { updateStatusLabel, useUpdateStatus } from '../lib/useUpdateStatus'
import { useGithubAuthStore } from '../store/githubAuthStore'
import { pendingMessageCount, useInboxStore } from '../store/inboxStore'
import { useRepoStore } from '../store/repoStore'
import { LaneMark } from './RepoLane'

interface ItemProps {
  icon: JSX.Element
  label: string
  /** The tooltip with the menu open, when it says more than the label. */
  hint?: string
  ariaLabel?: string
  count?: number
  attention?: boolean
  current?: boolean
  open: boolean
  onClick: () => void
}

function Item({ icon, label, hint, ariaLabel, count, attention, current, open, onClick }: ItemProps): JSX.Element {
  return (
    <button
      type="button"
      className="side-menu-item"
      aria-current={current ? 'page' : undefined}
      aria-label={ariaLabel ?? (count ? `${label} (${count})` : label)}
      // Closed, the label is not on screen: the tooltip says it.
      title={hint ?? (open ? undefined : label)}
      data-tooltip-side="right"
      onClick={onClick}
    >
      <span className="side-menu-icon">{icon}</span>
      <span className="side-menu-label">{label}</span>
      {Boolean(count) && <span className={`side-menu-count count-badge ${attention ? 'is-attention' : ''}`}>{count}</span>}
    </button>
  )
}

interface Props {
  open: boolean
  /** Not enough room beside the work: open, it goes over it. */
  floating: boolean
  onClose: () => void
}

/** The repository's views, on the window's frame: icons only, or with their labels. */
export default function SideMenu({ open, floating, onClose }: Props): JSX.Element {
  const view = useRepoStore((s) => s.view)
  const setView = useRepoStore((s) => s.setView)
  const closeRepository = useRepoStore((s) => s.closeRepository)
  const leaveView = useRepoStore((s) => s.leaveView)
  const changeCount = useRepoStore((s) => s.status?.entries.length ?? 0)
  const pendingMessages = useInboxStore(pendingMessageCount)
  const user = useGithubAuthStore((s) => s.user)
  const loadCurrentUser = useGithubAuthStore((s) => s.loadCurrentUser)
  const updateStatus = useUpdateStatus()
  const messages = useT()
  const t = messages.topBar
  const updateLabel = updateStatusLabel(messages.about, updateStatus)
  const ref = useRef<HTMLElement>(null)
  const overWork = open && floating

  useEffect(() => {
    void loadCurrentUser('github.com')
  }, [loadCurrentUser])

  useClickOutside(ref, () => {
    if (overWork) onClose()
  })
  useEffect(() => {
    if (!overWork) return
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [overWork, onClose])

  const go = (action: () => void) => (): void => {
    action()
    if (overWork) onClose()
  }

  const views: { id: typeof view; label: string; icon: LucideIcon; count?: number; attention?: boolean }[] = [
    { id: 'changes', label: t.tabs.changes, icon: FileDiff, count: changeCount },
    { id: 'history', label: t.tabs.history, icon: Clock },
    { id: 'stash', label: t.tabs.stash, icon: Archive },
    { id: 'pullRequests', label: t.tabs.pullRequests, icon: GitPullRequest },
    { id: 'actions', label: t.tabs.actions, icon: Workflow },
    { id: 'collaborators', label: t.tabs.collaborators, icon: Users },
    { id: 'dashboard', label: t.tabs.dashboard, icon: LayoutDashboard },
    { id: 'messages', label: messages.inbox.title, icon: Inbox, count: pendingMessages, attention: true }
  ]
  const displayName = user ? user.name?.trim() || user.login : ''

  return (
    <div className="side-menu-slot" data-open={open || undefined} data-floating={floating || undefined}>
      <nav ref={ref} className="side-menu" aria-label={t.repoViews}>
        <div className="side-menu-brand" aria-hidden>
          <span className="side-menu-icon">
            <LaneMark size={28} />
          </span>
          <span className="side-menu-label">OpenGitDesktop</span>
        </div>
        <Item open={open} icon={<ArrowLeft size={17} aria-hidden />} label={t.backToRecents} onClick={() => leaveView(closeRepository)} />
        <div className="side-menu-gap" />
        {views.map(({ id, icon: Icon, ...item }) => (
          <Item key={id} {...item} open={open} icon={<Icon size={17} aria-hidden />} current={view === id} onClick={go(() => setView(id))} />
        ))}
        <div className="side-menu-gap flex-1" />
        {updateLabel && (
          <Item
            open={open}
            icon={
              <DownloadCloud
                size={17}
                className={`text-command-blue ${updateStatus.state === 'downloading' ? 'animate-pulse' : ''}`}
                aria-hidden
              />
            }
            label={updateLabel}
            onClick={go(() => setView('about'))}
          />
        )}
        <Item
          open={open}
          icon={<Settings2 size={17} aria-hidden />}
          label={t.tabs.settings}
          current={view === 'settings'}
          onClick={go(() => setView('settings'))}
        />
        {user && (
          <Item
            open={open}
            icon={<img src={user.avatarUrl} alt="" className="size-6 max-w-none rounded-full bg-coal-raised object-cover" />}
            label={displayName}
            hint={t.githubAccountTitle(displayName, user.login)}
            ariaLabel={t.githubAccountAria(displayName)}
            onClick={go(() => openSettings('general'))}
          />
        )}
      </nav>
    </div>
  )
}
