import { useEffect, useId, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { AlertCircle, CheckCheck, CheckCircle2, RefreshCw, X } from 'lucide-react'
import ConfirmDialog from '../components/ConfirmDialog'
import EmptyState from '../components/EmptyState'
import MessageLine from '../components/MessageLine'
import SegmentThumb from '../components/SegmentThumb'
import { InvitationPane, NotificationPane, StarPane } from '../components/MessagePane'
import Github from '../components/icons/Github'
import { isNewStar, useInboxStore } from '../store/inboxStore'
import { useGithubAuthStore } from '../store/githubAuthStore'
import { usePullRequestStore } from '../store/pullRequestStore'
import { useLocale, useT } from '../lib/i18n'
import { relativeTime } from '../lib/relativeTime'
import { buildTimeline, type TimelineItem } from '../lib/messageTimeline'
import type { ReceivedInvitation } from '../../../shared/github'

// The ones waiting on this person, as opposed to news about something they follow.
const NEEDS_YOU = new Set(['review_requested', 'mention', 'team_mention', 'assign', 'security_alert'])

type Filter = 'all' | 'notifications' | 'stars'

type Message = TimelineItem | { type: 'invitation'; at: string; key: string; invitation: ReceivedInvitation }

function LoadingRows({ label }: { label: string }): JSX.Element {
  return (
    <div role="status" className="flex flex-col gap-7 pl-[46px] pt-6">
      <span className="sr-only">{label}</span>
      {[78, 60, 70].map((width) => (
        <span key={width} aria-hidden>
          <span className="inbox-ghost" style={{ width: `${width}%` }} />
          <span className="inbox-ghost is-small" style={{ width: `${width - 24}%` }} />
        </span>
      ))}
    </div>
  )
}

/** Up and down move through the list, opening each message on the way. */
function moveBetweenMessages(e: KeyboardEvent<HTMLElement>): void {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-view]')]
  const next = rows[rows.indexOf(document.activeElement as HTMLElement) + (e.key === 'ArrowDown' ? 1 : -1)]
  if (!next) return
  e.preventDefault()
  next.focus()
  next.click()
}

function MessagesView(): JSX.Element {
  const invitations = useInboxStore((s) => s.invitations)
  const notifications = useInboxStore((s) => s.notifications)
  const stars = useInboxStore((s) => s.stars)
  const signedIn = useInboxStore((s) => s.signedIn)
  const isLoading = useInboxStore((s) => s.isLoading)
  const answeringId = useInboxStore((s) => s.answeringId)
  const checkedAt = useInboxStore((s) => s.checkedAt)
  const error = useInboxStore((s) => s.error)
  const notice = useInboxStore((s) => s.notice)
  const refresh = useInboxStore((s) => s.refresh)
  const accept = useInboxStore((s) => s.accept)
  const decline = useInboxStore((s) => s.decline)
  const markRead = useInboxStore((s) => s.markRead)
  const markAllRead = useInboxStore((s) => s.markAllRead)
  const markStarsSeen = useInboxStore((s) => s.markStarsSeen)
  const clearNotice = useInboxStore((s) => s.clearNotice)
  const prUser = usePullRequestStore((s) => s.user)
  const startScreenUser = useGithubAuthStore((s) => s.user)
  const [declining, setDeclining] = useState<ReceivedInvitation | null>(null)
  const [joined, setJoined] = useState<ReceivedInvitation | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  // With its place in the list: once it is read and gone, the one that took its place opens.
  const [opened, setOpened] = useState({ key: '', index: 0 })
  // Opening the tab counts as seeing the stars, but they stay marked for this visit.
  const [newStarsSince] = useState(() => useInboxStore.getState().starsSeenAt)
  const heading = useId()
  const messages = useT()
  const t = messages.inbox
  const locale = useLocale()

  useEffect(() => {
    // What the background check last saw can be minutes old by the time someone
    // looks, but one already on its way is as fresh as this one would be.
    if (!useInboxStore.getState().isLoading) void refresh()
    markStarsSeen()
  }, [refresh, markStarsSeen])

  const busy = answeringId !== null
  const newStars = stars.filter((star) => isNewStar(star, newStarsSince)).length

  const summaryParts = [
    invitations.length > 0 && t.summaryInvitations(invitations.length),
    notifications.length > 0 && t.summaryNotifications(notifications.length),
    newStars > 0 && t.summaryStars(newStars)
  ].filter((part): part is string => Boolean(part))
  const summary =
    summaryParts.length > 0
      ? t.summary(new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(summaryParts))
      : stars.length > 0
        ? t.allClearWithStars(stars.length)
        : t.allClear

  async function handleAccept(invitation: ReceivedInvitation): Promise<void> {
    await accept(invitation)
    if (!useInboxStore.getState().invitations.some((i) => i.id === invitation.id)) setJoined(invitation)
  }

  function dismissJoined(): void {
    setJoined(null)
    clearNotice()
  }

  const showBoth = notifications.length > 0 && stars.length > 0
  const shownFilter = showBoth ? filter : 'all'
  const filters: { id: Filter; label: string; count: number }[] = [
    { id: 'all', label: t.filterAll, count: notifications.length + stars.length },
    { id: 'notifications', label: t.filterNotifications, count: notifications.length },
    { id: 'stars', label: t.filterStars, count: stars.length }
  ]

  const invited: Message[] = [...(joined ? [joined] : []), ...invitations].map((invitation) => ({
    type: 'invitation',
    at: invitation.createdAt,
    key: `invitation:${invitation.id}`,
    invitation
  }))
  const groups: { title: string; items: Message[] }[] = [
    ...(invited.length > 0 ? [{ title: t.invitationsTitle, items: invited }] : []),
    ...buildTimeline(shownFilter === 'stars' ? [] : notifications, shownFilter === 'notifications' ? [] : stars).map(({ bucket, items }) => ({
      title: t.buckets[bucket],
      items
    }))
  ]
  const list = groups.flatMap((group) => group.items)
  const current = list.find((message) => message.key === opened.key) ?? list[Math.min(opened.index, list.length - 1)]

  function row(message: Message): JSX.Element {
    const index = list.indexOf(message)
    const reason = message.type === 'notification' ? t.reasons[message.notification.reason] : undefined
    const repo = message.type === 'notification' ? message.notification.repoFullName : message.type === 'star' ? message.star.repoFullName : message.invitation.repoFullName
    return (
      <li key={message.key}>
        <button
          type="button"
          data-view={message.key}
          aria-current={message === current || undefined}
          onClick={() => setOpened({ key: message.key, index })}
          className="message-row"
          style={{ '--i': index } as CSSProperties}
        >
          <span className="message-dot" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="message-title">
              {message.type === 'notification' ? (
                message.notification.title
              ) : (
                <>
                  {message.type === 'star' ? message.star.login : (message.invitation.inviterLogin ?? t.someone)}{' '}
                  <span className="font-normal opacity-75">{message.type === 'star' ? t.starredVerb : t.invitedVerb}</span>
                </>
              )}
            </span>
            <span className="message-meta">
              {reason && message.type === 'notification' && (
                <>
                  <span className={NEEDS_YOU.has(message.notification.reason) ? 'message-reason' : undefined}>{reason}</span>
                  {' · '}
                </>
              )}
              {repo}
              {message.type === 'star' && isNewStar(message.star, newStarsSince) && <span className="message-new"> · {t.newStar}</span>}
            </span>
          </span>
          <time dateTime={message.at} className="message-time">
            {relativeTime(locale, message.at)}
          </time>
        </button>
      </li>
    )
  }

  function pane(message: Message): JSX.Element {
    // The key starts each pane over: its entrance, its scroll and what it was loading.
    if (message.type === 'star') return <StarPane key={message.key} star={message.star} />
    if (message.type === 'notification') {
      return <NotificationPane key={message.key} notification={message.notification} onRead={() => void markRead(message.notification.id)} />
    }
    const { invitation } = message
    return (
      <InvitationPane
        key={message.key}
        invitation={invitation}
        viewer={prUser ?? startScreenUser}
        joined={invitation === joined}
        accepting={answeringId === invitation.id}
        busy={busy}
        onAccept={() => void handleAccept(invitation)}
        onDecline={() => setDeclining(invitation)}
        onDismiss={dismissJoined}
      />
    )
  }

  return (
    <div className="messages">
      <div className="message-split">
        <section className="message-list" aria-labelledby={heading}>
          <header className="flex items-center gap-1">
            <h1 id={heading} className="min-w-0 flex-1 text-[22px] font-semibold leading-8 tracking-tight text-primary-text">
              {t.title}
            </h1>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={isLoading || busy}
              className="btn-ghost size-8 px-0"
              aria-label={t.refreshAria}
              title={checkedAt === null ? t.refresh : `${t.refresh} · ${t.checkedAt(relativeTime(locale, new Date(checkedAt).toISOString()))}`}
            >
              <RefreshCw size={14} className={isLoading ? 'animate-spin' : undefined} aria-hidden />
            </button>
            {notifications.length > 0 && (
              <button type="button" onClick={() => void markAllRead()} className="btn-ghost size-8 px-0" aria-label={t.markAllRead} title={t.markAllRead}>
                <CheckCheck size={16} aria-hidden />
              </button>
            )}
          </header>
          {signedIn && (
            <p className="mt-1 text-caption text-secondary-text" aria-live="polite">
              {summary}
            </p>
          )}

          {error && (
            <p role="alert" className="mt-3 flex items-start gap-1.5 rounded-md bg-danger-red-soft px-3 py-2 text-caption text-danger-red">
              <AlertCircle size={13} className="mt-px shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{error}</span>
            </p>
          )}
          {notice && !joined && (
            <div role="status" className="mt-3 flex items-center gap-1.5 rounded-md bg-success-green-soft px-3 py-2 text-caption text-success-green">
              <CheckCircle2 size={13} className="shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 break-words">{notice}</span>
              <button type="button" onClick={clearNotice} className="hit-area shrink-0 rounded-sm p-0.5 hover:bg-hover-overlay" aria-label={messages.common.dismissSuccess}>
                <X size={13} aria-hidden />
              </button>
            </div>
          )}

          {showBoth && (
            <div role="radiogroup" aria-label={t.filterAria} className="clone-segmented mt-3.5 flex">
              <SegmentThumb activeKey={shownFilter} />
              {filters.map(({ id, label, count }) => (
                <button key={id} type="button" role="radio" aria-checked={shownFilter === id} onClick={() => setFilter(id)} className="clone-segment px-2 flex-1 justify-center">
                  {label}
                  <span className="tabular-nums">{count}</span>
                </button>
              ))}
            </div>
          )}

          {current ? (
            // The arrow keys only move between the buttons inside, which stay the controls.
            // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
            <div className="message-thread" onKeyDown={moveBetweenMessages}>
              <SegmentThumb activeKey={`${current.key}:${list.length}`} vertical />
              <MessageLine activeKey={`${current.key}:${list.length}`} />
              {groups.map((group) => (
                <div key={group.title}>
                  <h2 data-day className="message-day">
                    <span className="message-dot" aria-hidden />
                    {group.title}
                  </h2>
                  <ul>{group.items.map(row)}</ul>
                </div>
              ))}
            </div>
          ) : (
            signedIn === null && isLoading && <LoadingRows label={t.loading} />
          )}
        </section>

        {current ? (
          pane(current)
        ) : signedIn === false ? (
          <EmptyState icon={Github} heading title={t.signedOutTitle} hint={t.signedOut} />
        ) : (
          signedIn && <EmptyState icon={CheckCircle2} tone="success" heading title={t.emptyTitle} hint={t.empty} />
        )}
      </div>

      <ConfirmDialog
        open={declining !== null}
        danger
        title={t.declineDialogTitle}
        message={declining ? t.declineDialogMessage(declining.repoFullName) : ''}
        confirmLabel={t.decline}
        onConfirm={() => {
          if (declining) void decline(declining)
          setDeclining(null)
        }}
        onCancel={() => setDeclining(null)}
      />
    </div>
  )
}

export default MessagesView
