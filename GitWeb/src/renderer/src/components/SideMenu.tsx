import { useEffect, useRef } from 'react'
import {
  Archive,
  ArrowLeft,
  Clock,
  DownloadCloud,
  FileDiff,
  FolderGit2,
  GitPullRequest,
  Inbox,
  LayoutDashboard,
  PanelLeft,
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
import { useRepoStore, type ViewName } from '../store/repoStore'
import { LaneMark } from './RepoLane'
import SegmentThumb from './SegmentThumb'

interface ItemProps {
  icon: JSX.Element
  label: string
  /** A second, quieter line under the label. */
  detail?: string
  /** The tooltip with the menu open, when it says more than the label. */
  hint?: string
  ariaLabel?: string
  count?: number
  attention?: boolean
  /** The view it opens: the sliding marker goes to it. */
  view?: ViewName
  current?: boolean
  className?: string
  open: boolean
  onClick: () => void
}

function Item({ icon, label, detail, hint, ariaLabel, count, attention, view, current, className = '', open, onClick }: ItemProps): JSX.Element {
  return (
    <button
      type="button"
      className={`side-menu-item ${className}`}
      data-view={view}
      aria-current={current ? 'page' : undefined}
      aria-label={ariaLabel ?? (count ? `${label} (${count})` : label)}
      // Closed, the label is not on screen: the tooltip says it.
      title={hint ?? (open ? undefined : label)}
      data-tooltip-side="right"
      onClick={onClick}
    >
      <span className="side-menu-icon">{icon}</span>
      <span className="side-menu-label">
        {label}
        {detail && <span className="side-menu-detail">{detail}</span>}
      </span>
      {Boolean(count) && <span className={`side-menu-count count-badge ${attention ? 'is-attention' : ''}`}>{count}</span>}
    </button>
  )
}

interface MenuView {
  id: ViewName
  label: string
  icon: LucideIcon
  count?: number
  attention?: boolean
}

interface MenuGroup {
  title: string
  views: MenuView[]
}

interface Props {
  open: boolean
  /** Not enough room beside the work: open, it goes over it. */
  floating: boolean
  onToggle: () => void
}

/**
 * The way around, on the window's frame: icons only, or with their labels. With a
 * repository open it lists its views; without one, what the app has besides them.
 */
export default function SideMenu({ open, floating, onToggle }: Props): JSX.Element {
  const home = useRepoStore((s) => s.currentRepoPath === null)
  const view = useRepoStore((s) => s.view)
  const setView = useRepoStore((s) => s.setView)
  const closeRepository = useRepoStore((s) => s.closeRepository)
  const leaveView = useRepoStore((s) => s.leaveView)
  const changeCount = useRepoStore((s) => s.status?.entries.length ?? 0)
  const pendingMessages = useInboxStore(pendingMessageCount)
  const user = useGithubAuthStore((s) => s.user)
  const loadCurrentUser = useGithubAuthStore((s) => s.loadCurrentUser)
  const [updateStatus] = useUpdateStatus()
  const messages = useT()
  const t = messages.topBar
  const updateLabel = updateStatusLabel(messages.about, updateStatus)
  const ref = useRef<HTMLElement>(null)
  const overWork = open && floating

  useEffect(() => {
    void loadCurrentUser('github.com')
  }, [loadCurrentUser])

  useClickOutside(ref, () => {
    if (overWork) onToggle()
  })
  useEffect(() => {
    if (!overWork) return
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape') onToggle()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [overWork, onToggle])

  const go = (action: () => void) => (): void => {
    action()
    if (overWork) onToggle()
  }

  const inbox: MenuView = { id: 'messages', label: messages.inbox.title, icon: Inbox, count: pendingMessages, attention: true }
  const homeGroups: MenuGroup[] = [{ title: t.start, views: [{ id: 'changes', label: messages.initial.repositories, icon: FolderGit2 }, inbox] }]
  const repoGroups: MenuGroup[] = [
    {
      title: t.menuRepository,
      views: [
        { id: 'changes', label: t.tabs.changes, icon: FileDiff, count: changeCount },
        { id: 'history', label: t.tabs.history, icon: Clock },
        { id: 'stash', label: t.tabs.stash, icon: Archive },
        { id: 'pullRequests', label: t.tabs.pullRequests, icon: GitPullRequest },
        { id: 'actions', label: t.tabs.actions, icon: Workflow }
      ]
    },
    {
      title: t.menuOverview,
      views: [
        { id: 'dashboard', label: t.tabs.dashboard, icon: LayoutDashboard },
        { id: 'collaborators', label: t.tabs.collaborators, icon: Users },
        inbox
      ]
    }
  ]
  const groups = home ? homeGroups : repoGroups
  const displayName = user ? user.name?.trim() || user.login : ''

  return (
    <div className="side-menu-slot" data-open={open || undefined} data-floating={floating || undefined}>
      <nav ref={ref} className="side-menu" aria-label={home ? t.start : t.repoViews}>
        {/* Signing in adds the account at the foot and moves Settings up: place the marker again. */}
        <SegmentThumb activeKey={`${view}:${user?.login ?? ''}`} vertical />
        <div className="side-menu-brand" aria-hidden>
          <span className="side-menu-icon side-menu-mark">
            <LaneMark size={27} />
          </span>
          <span className="side-menu-label">OpenGitDesktop</span>
        </div>
        {home ? (
          // Without a repository there is no top bar to hold this button.
          <Item open={open} icon={<PanelLeft size={18} aria-hidden />} label={open ? t.closeMenu : t.openMenu} onClick={onToggle} />
        ) : (
          <Item open={open} icon={<ArrowLeft size={18} aria-hidden />} label={t.backToRecents} className="is-back" onClick={() => leaveView(closeRepository)} />
        )}
        {groups.map(({ title, views }) => (
          <div key={title} role="group" aria-label={title} className="side-menu-group">
            {views.map(({ id, icon: Icon, ...item }) => (
              <Item key={id} {...item} view={id} open={open} icon={<Icon size={18} aria-hidden />} current={view === id} onClick={go(() => setView(id))} />
            ))}
          </div>
        ))}
        <div className="min-h-2 flex-1" />
        <div className="side-menu-group">
          {updateLabel && (
            <Item
              open={open}
              icon={
                <DownloadCloud
                  size={18}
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
            icon={<Settings2 size={18} aria-hidden />}
            label={t.tabs.settings}
            view="settings"
            current={view === 'settings'}
            onClick={go(() => setView('settings'))}
          />
          {user && (
            <Item
              open={open}
              icon={<img src={user.avatarUrl} alt="" className="side-menu-avatar" />}
              label={displayName}
              detail={`@${user.login}`}
              hint={t.githubAccountTitle(displayName, user.login)}
              ariaLabel={t.githubAccountAria(displayName)}
              onClick={go(() => openSettings('general'))}
            />
          )}
        </div>
      </nav>
    </div>
  )
}
