import { useState } from 'react'

function initials(name: string): string {
  const parts = name.replace(/[<>@].*$/, '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  return ((parts[0][0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase()
}

/** Who made a commit: the photo of their GitHub account over their initials, which stay when there is none. */
export default function AuthorBadge({ name, slot, photo }: { name: string; slot: number; photo?: string }): JSX.Element {
  const [loaded, setLoaded] = useState<string | null>(null)
  const color = (slot % 8) + 1
  return (
    <span
      className="author-badge relative grid size-8 shrink-0 place-items-center overflow-hidden rounded-full text-meta font-semibold"
      style={{ backgroundColor: `var(--viz-${color})`, color: `var(--viz-${color}-ink)` }}
      aria-hidden
    >
      {initials(name)}
      {photo && (
        <img
          src={photo}
          alt=""
          onLoad={() => setLoaded(photo)}
          className={`absolute inset-0 size-full object-cover transition-opacity duration-300 ${loaded === photo ? '' : 'opacity-0'}`}
        />
      )}
    </span>
  )
}
