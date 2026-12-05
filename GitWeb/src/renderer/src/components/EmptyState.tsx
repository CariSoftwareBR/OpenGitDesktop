import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

interface EmptyStateProps {
  icon: LucideIcon
  title: ReactNode
  /** One or two lines under the title. */
  hint?: ReactNode
  /** Tints the mark: success for a finished state, command for an invitation to act, danger for a failure. */
  tone?: 'neutral' | 'success' | 'command' | 'danger'
  /** A pane that is the page's whole content names it with a heading. */
  heading?: boolean
  className?: string
  /** Chips, actions or a closing line under the hint. */
  children?: ReactNode
}

/** What a pane shows when it has nothing to list or display yet. */
export default function EmptyState({
  icon: Icon,
  title,
  hint,
  tone = 'neutral',
  heading = false,
  className = '',
  children
}: EmptyStateProps): JSX.Element {
  const Title = heading ? 'h2' : 'p'
  return (
    <div className={`empty-state ${className}`} data-tone={tone}>
      <span className="empty-state-mark">
        <Icon size={24} strokeWidth={1.75} aria-hidden />
      </span>
      <Title className="empty-state-title">{title}</Title>
      {hint && <p className="empty-state-hint">{hint}</p>}
      {children}
    </div>
  )
}
