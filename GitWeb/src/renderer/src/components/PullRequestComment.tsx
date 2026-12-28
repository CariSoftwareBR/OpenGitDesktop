import { useRef } from 'react'
import Avatar from './Avatar'
import Markdown from './Markdown'
import TranslateButton from './TranslateButton'
import type { PullRequestComment as Comment } from '../lib/github'
import { useFormatters, useLocale } from '../lib/i18n'
import { relativeTime } from '../lib/relativeTime'
import { useTranslation } from '../lib/useTranslation'

/** A comment of the thread. */
function PullRequestComment({ comment }: { comment: Comment }): JSX.Element {
  const fmt = useFormatters()
  const locale = useLocale()
  const rootRef = useRef<HTMLDivElement>(null)
  const translation = useTranslation(comment.body)
  const { text, touched } = translation

  async function toggle(): Promise<void> {
    await translation.toggle()
    // One text is often longer than the other: what grew comes into view whole.
    requestAnimationFrame(() => rootRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
  }

  return (
    <div ref={rootRef} className="flex items-start gap-2.5">
      <Avatar login={comment.authorLogin} size={26} />
      <div className="pr-comment min-w-0 flex-1 rounded-md px-3 py-2">
        <div className="flex items-center gap-2">
          <strong className="text-caption font-semibold text-primary-text">{comment.authorLogin}</strong>
          <time dateTime={comment.createdAt} className="shrink-0 text-caption text-tertiary-text" title={fmt.dateTime(comment.createdAt)}>
            {relativeTime(locale, comment.createdAt)}
          </time>
          <TranslateButton translation={{ ...translation, toggle }} />
        </div>
        <div key={String(text !== null)} className={`mt-0.5 text-body text-secondary-text ${touched ? 'diff-enter' : ''}`}>
          <Markdown text={text ?? comment.body} images />
        </div>
      </div>
    </div>
  )
}

export default PullRequestComment
