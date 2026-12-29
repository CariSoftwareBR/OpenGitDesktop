import { useState } from 'react'
import { Image } from 'lucide-react'
import { useT } from '../lib/i18n'

// Asked for once: the site already knows, and the Markdown around it remounts often.
const shownImages = new Set<string>()

// The address as written, not resolved: anything unusual counts as another site.
function isOnGitHub(address: string): boolean {
  return /^https:\/\/(github\.com|[\w-]+\.(githubusercontent|githubassets)\.com)\//i.test(address)
}

function siteOf(src: string): string {
  try {
    return new URL(src).host
  } catch {
    return src
  }
}

/**
 * An image in text published on GitHub. Loading one tells its server that
 * someone opened the page, so one from another site waits for a click.
 */
export function PublishedImage({ src, alt }: { src?: unknown; alt?: string }): JSX.Element | null {
  const t = useT().common
  const [, setAsked] = useState(false)
  if (typeof src !== 'string' || !src) return null
  if (isOnGitHub(src) || shownImages.has(src)) return <img src={src} alt={alt ?? ''} />
  return (
    <button
      type="button"
      title={src}
      onClick={(event) => {
        // Often inside a link (a badge): the click is for the image alone.
        event.preventDefault()
        event.stopPropagation()
        shownImages.add(src)
        setAsked(true)
      }}
      // inline-flex: the underline of a link around it does not reach inside.
      className="my-1 inline-flex w-full max-w-90 align-top items-center gap-2.5 rounded-sm border border-default-border px-3 py-2 text-left transition-colors hover:bg-hover-overlay"
    >
      <Image size={18} className="shrink-0 text-tertiary-text" aria-hidden />
      <span className="min-w-0">
        <span className="block font-medium text-primary-text">{t.showImage}</span>
        <span className="block truncate text-caption text-tertiary-text">{[alt, siteOf(src)].filter(Boolean).join(' · ')}</span>
      </span>
    </button>
  )
}

/** The other addresses a `<picture>` may load: kept only when all are GitHub's. */
export function PublishedSource({ srcSet, media, type }: { srcSet?: string; media?: string; type?: string }): JSX.Element | null {
  const addresses = (srcSet ?? '').split(/[\s,]+/).filter((part) => part && !/^[\d.]+[wxh]$/.test(part))
  return addresses.length > 0 && addresses.every(isOnGitHub) ? <source srcSet={srcSet} media={media} type={type} /> : null
}
