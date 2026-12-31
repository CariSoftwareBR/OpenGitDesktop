import type { Locale } from '../../../shared/i18n'

const cache = new Map<string, Intl.RelativeTimeFormat>()

function formatter(locale: Locale, numeric: 'always' | 'auto'): Intl.RelativeTimeFormat {
  const key = `${locale} ${numeric}`
  let rtf = cache.get(key)
  if (!rtf) {
    rtf = new Intl.RelativeTimeFormat(locale, { numeric, style: 'short' })
    cache.set(key, rtf)
  }
  return rtf
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60]
]

/** "há 3 horas" / "3 hours ago" — compact, for dense lists. */
export function relativeTime(locale: Locale, iso: string, now = Date.now()): string {
  const seconds = (Date.parse(iso) - now) / 1000
  if (!Number.isFinite(seconds)) return iso
  for (const [unit, size] of UNITS) {
    // Not 'auto', whose "yesterday" and "last month" are calendar words: this is time elapsed.
    if (Math.abs(seconds) >= size) return formatter(locale, 'always').format(Math.round(seconds / size), unit)
  }
  return formatter(locale, 'auto').format(0, 'minute')
}

/** How long from `startIso` to `endIso` (or to now): "45s", "3m 12s", "1h 4m". */
export function elapsed(startIso: string, endIso: string | null, now = Date.now()): string {
  const total = Math.max(0, Math.round(((endIso ? Date.parse(endIso) : now) - Date.parse(startIso)) / 1000))
  if (!Number.isFinite(total)) return ''
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${m}m`
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

/** 0 for the newest commit of a set, 1 for the oldest — drives blame's age tint. */
export function ageRatio(iso: string, newest: number, oldest: number): number {
  if (newest <= oldest) return 0
  const t = Date.parse(iso)
  return Math.min(1, Math.max(0, (newest - t) / (newest - oldest)))
}
