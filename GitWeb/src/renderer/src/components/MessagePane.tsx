import { useEffect, useState } from 'react'
import { Check, ExternalLink, Loader2, Lock, Star, X } from 'lucide-react'
import Markdown from './Markdown'
import TranslateButton from './TranslateButton'
import { joinTitled, splitTitled } from '../lib/ai/translate'
import { useTranslation } from '../lib/useTranslation'
import { useLocale, useT } from '../lib/i18n'
import { relativeTime } from '../lib/relativeTime'
import { messageKey, roleLabel, useInboxStore } from '../store/inboxStore'
import Avatar from './Avatar'
import type { GitHubNotification, ReceivedInvitation, RepositoryStar } from '../../../shared/github'

type MergeState = 'pending' | 'merging' | 'merged'

interface Person {
  login: string
  avatarUrl: string
}

/**
 * An invitation drawn as what it is in Git terms: the person's own branch coming
 * in to join the repository's line. Dashed until accepted, and accepting
 * completes the merge.
 */
function InvitationGraph({ inviter, viewer, state }: { inviter: ReceivedInvitation; viewer: Person | null; state: MergeState }): JSX.Element {
  return (
    <div className={`inbox-merge is-${state}`} aria-hidden>
      <svg width="320" height="124" viewBox="0 0 320 124" fill="none">
        <path className="inbox-merge-main" pathLength={1} d="M28 30 H318" />
        <path className="inbox-merge-branch" pathLength={1} d="M28 94 H92 C150 94 150 30 208 30" />
        <circle className="inbox-merge-node" cx="208" cy="30" r="9" />
      </svg>
      <span className="inbox-merge-avatar" style={{ top: 4 }}>
        <Avatar login={inviter.inviterLogin ?? ''} src={inviter.inviterAvatarUrl} size={52} />
      </span>
      <span className="inbox-merge-avatar" style={{ top: 68 }}>
        <Avatar login={viewer?.login ?? ''} src={viewer?.avatarUrl} size={52} />
      </span>
    </div>
  )
}

interface InvitationProps {
  invitation: ReceivedInvitation
  viewer: Person | null
  /** Just accepted: the pane says so until it is dismissed. */
  joined: boolean
  accepting: boolean
  busy: boolean
  onAccept: () => void
  onDecline: () => void
  onDismiss: () => void
}

export function InvitationPane({ invitation, viewer, joined, accepting, busy, onAccept, onDecline, onDismiss }: InvitationProps): JSX.Element {
  const messages = useT()
  const t = messages.inbox
  const locale = useLocale()
  const repo = invitation.repoFullName
  return (
    <article className={`lit-pane message-pane ${joined ? 'is-joined' : ''}`}>
      <div className="message-body">
        <InvitationGraph inviter={invitation} viewer={viewer} state={joined ? 'merged' : accepting ? 'merging' : 'pending'} />
        <h2 className="message-heading">
          {joined ? t.joinedTitle(repo) : t.joinTitle(repo)}
          {invitation.isPrivate && (
            <span title={t.privateRepo} className="ml-2.5 inline-block align-middle text-secondary-text">
              <Lock size={18} aria-label={t.privateRepo} />
            </span>
          )}
        </h2>
        <p role={joined ? 'status' : undefined} className="message-lead">
          {joined ? t.acceptedShort : t.invitedBy(invitation.inviterLogin ?? t.someone, roleLabel(invitation.role), relativeTime(locale, invitation.createdAt))}
        </p>
        <div className="message-actions">
          {joined ? (
            <>
              <a href={invitation.htmlUrl.replace(/\/invitations$/, '')} target="_blank" rel="noreferrer" className="btn-primary">
                <ExternalLink size={14} aria-hidden />
                {t.openOnGitHub}
              </a>
              <button type="button" onClick={onDismiss} className="btn-ghost size-9 px-0" aria-label={messages.common.dismissSuccess}>
                <X size={15} aria-hidden />
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onAccept} disabled={busy} aria-label={t.acceptAria(repo)} className="btn-primary inbox-accept">
                {accepting ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
                {t.accept}
              </button>
              <button type="button" onClick={onDecline} disabled={busy} aria-label={t.declineAria(repo)} className="btn-secondary">
                {t.decline}
              </button>
              <a href={invitation.htmlUrl} target="_blank" rel="noreferrer" className="btn-ghost size-9 px-0" title={t.viewOnGitHub} aria-label={t.viewOnGitHubAria(repo)}>
                <ExternalLink size={14} aria-hidden />
              </a>
            </>
          )}
        </div>
      </div>
    </article>
  )
}

export function NotificationPane({ notification, onRead }: { notification: GitHubNotification; onRead: () => void }): JSX.Element {
  const messages = useT()
  const t = messages.inbox
  const locale = useLocale()
  const { id, updatedAt } = notification
  const message = useInboxStore((s) => s.messages[messageKey(notification)])
  const loadMessage = useInboxStore((s) => s.loadMessage)
  const [failed, setFailed] = useState(false)
  const reason = t.reasons[notification.reason]
  const translation = useTranslation(joinTitled(notification.title, message?.text ?? ''))
  const translated = translation.text === null ? null : splitTitled(translation.text)

  useEffect(() => {
    if (message !== undefined) return
    let left = false
    loadMessage({ id, updatedAt }).catch(() => {
      if (!left) setFailed(true)
    })
    return () => {
      left = true
    }
  }, [message, loadMessage, id, updatedAt])

  return (
    <article className="lit-pane message-pane">
      <div className="message-body">
        <div className="message-from">
          {message?.author && <Avatar login={message.author} src={message.avatarUrl} size={44} />}
          <div className="min-w-0">
            <p className="font-medium text-primary-text">
              {message?.author ?? notification.repoFullName}
              {reason && <span className="font-normal"> · {reason}</span>}
            </p>
            <p className="text-caption">
              {[t.kinds[notification.kind] ?? notification.kind, message?.author && notification.repoFullName, relativeTime(locale, updatedAt)].filter(Boolean).join(' · ')}
            </p>
          </div>
          <TranslateButton translation={translation} />
        </div>
        <h2 className="message-heading">{translated?.title ?? notification.title}</h2>
        {message?.text.trim() ? (
          <div key={String(translated !== null)} className={`message-text ${translation.touched ? 'diff-enter' : ''}`}>
            <Markdown text={translated?.body || message.text} />
          </div>
        ) : failed ? (
          <p role="alert" className="message-lead">
            {t.messageFailed}
          </p>
        ) : (
          message === undefined && (
            <div role="status" className="message-text">
              <span className="sr-only">{t.loading}</span>
              <span className="inbox-ghost w-4/5" />
              <span className="inbox-ghost mt-3 w-3/5" />
            </div>
          )
        )}
        <div className="message-actions">
          {/* Opening it is reading it, the same way it would be on GitHub. */}
          <a href={message?.htmlUrl ?? notification.htmlUrl} target="_blank" rel="noreferrer" onClick={onRead} className="btn-primary">
            <ExternalLink size={14} aria-hidden />
            {t.openOnGitHub}
          </a>
          <button type="button" onClick={onRead} className="btn-secondary" aria-label={t.markReadAria(notification.title)}>
            <Check size={14} aria-hidden />
            {t.markRead}
          </button>
        </div>
      </div>
    </article>
  )
}

export function StarPane({ star }: { star: RepositoryStar }): JSX.Element {
  const t = useT().inbox
  const locale = useLocale()
  return (
    <article className="lit-pane message-pane is-star">
      <div className="message-body">
        <span className="message-star">
          <Avatar login={star.login} src={star.avatarUrl} size={96} />
          <span>
            <Star size={20} fill="currentColor" strokeWidth={0} aria-hidden />
          </span>
        </span>
        <h2 className="message-heading">
          {star.login} {t.starredVerb}
        </h2>
        <p className="message-lead">
          {star.repoFullName} · {relativeTime(locale, star.starredAt)}
        </p>
        <div className="message-actions">
          <a href={star.profileUrl} target="_blank" rel="noreferrer" aria-label={t.viewProfileAria(star.login)} className="btn-primary">
            <ExternalLink size={14} aria-hidden />
            {t.viewProfile}
          </a>
        </div>
      </div>
    </article>
  )
}
