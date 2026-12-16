import { useId, useState, type ReactNode } from 'react'
import { CircleHelp } from 'lucide-react'
import { useT } from '../lib/i18n'

/** Compact section help — hidden until hover or click (pinned). */
export default function SectionHint({
  text,
  children,
  align = 'left',
  label
}: {
  text?: string
  children?: ReactNode
  align?: 'left' | 'right'
  /** The button's accessible name; a generic "more about this section" by default. */
  label?: string
}): JSX.Element {
  const [pinned, setPinned] = useState(false)
  const hintId = useId()
  const t = useT().changes

  return (
    <span className="group relative inline-flex shrink-0 items-center">
      <button
        type="button"
        className="hit-area rounded-sm p-0.5 text-tertiary-text transition-colors hover:text-secondary-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-command-blue"
        aria-label={label ?? t.sectionHelp}
        aria-expanded={pinned}
        aria-controls={hintId}
        onClick={(e) => {
          e.stopPropagation()
          setPinned((v) => !v)
        }}
        onBlur={() => setPinned(false)}
      >
        <CircleHelp size={12} aria-hidden />
      </button>
      <span
        id={hintId}
        role="tooltip"
        className={`pointer-events-none absolute top-full z-20 mt-1 w-64 rounded-md border border-default-border bg-coal-raised p-3 text-caption leading-snug text-secondary-text shadow-floating transition-opacity duration-100 ${
          align === 'right' ? 'right-0' : 'left-0'
        } ${pinned ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}
      >
        {children ?? text}
      </span>
    </span>
  )
}
