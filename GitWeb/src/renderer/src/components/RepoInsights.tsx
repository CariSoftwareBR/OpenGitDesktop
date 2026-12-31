import { useCallback, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, CloudOff, GitBranch, Laptop, Tag } from 'lucide-react'
import type { BranchOverview, ChurnPoint, CommitSummary, CommitSummaryWithStats, FileHotspot, TagInfo } from '../../../shared/git'
import { useFormatters, useLocale, useT } from '../lib/i18n'
import { relativeTime } from '../lib/relativeTime'
import AuthorBadge from './AuthorBadge'
import CommitSkyline, { type SkylineDay } from './CommitSkyline'
import CountUp from './CountUp'
import HoverGlass from './HoverGlass'
import HoverTip from './HoverTip'
import { PlusMinus } from './ToolVisualCard'

/**
 * The Dashboard's second act: what the code itself did (volume, hotspots),
 * a year at a glance, and the state of every branch. Pure presentation —
 * the view loads the data and hands it down.
 */

interface PeriodBin {
  start: number
  end: number
  label: string
  title: string
}

const DAY = 86_400_000

function startOfDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addDays(ts: number, n: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime()
}

function dayKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** 1 234 → "1,2 mil" style compaction, through the locale. */
function useCompact(): (n: number) => string {
  const locale = useLocale()
  return useMemo(() => {
    const format = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
    return (n: number) => format.format(n)
  }, [locale])
}

/* ── Code volume ───────────────────────────────────────────────────────── */

export function ChurnChart({ points, bins }: { points: ChurnPoint[]; bins: PeriodBin[] }): JSX.Element {
  const t = useT().dashboard
  const compact = useCompact()
  const fmt = useFormatters()
  const [active, setActive] = useState<number | null>(null)
  // Measured on hover, not read from the ref while rendering.
  const [wrapWidth, setWrapWidth] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)

  const series = useMemo(() => {
    const sums = bins.map(() => ({ additions: 0, deletions: 0 }))
    for (const point of points) {
      const time = Date.parse(point.date)
      // Bins are contiguous and ordered: a binary search would do, but a
      // year is at most 53 bins — a scan is clearer.
      const index = bins.findIndex((b) => time >= b.start && time < b.end)
      if (index >= 0) {
        sums[index].additions += point.additions
        sums[index].deletions += point.deletions
      }
    }
    return sums
  }, [points, bins])

  const totals = series.reduce((acc, s) => ({ additions: acc.additions + s.additions, deletions: acc.deletions + s.deletions }), { additions: 0, deletions: 0 })
  // One import of thousands of lines would press every other bar flat: it is
  // cut short, marked as cut, and says its number.
  const [first = 0, second = 0] = series.map((s) => Math.max(s.additions, s.deletions)).sort((a, b) => b - a)
  const max = Math.max(1, second > 0 && first > second * 4 ? second * 1.5 : first)
  const n = Math.max(1, series.length)
  const barGap = n > 40 ? 1 : 2

  return (
    <div className="flex flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <p className="flex items-baseline gap-1.5">
          <span className="text-[28px] font-semibold leading-none tracking-[-0.02em] text-diff-add-ink tabular-nums">+<CountUp value={totals.additions} format={compact} /></span>
          <span className="text-caption text-tertiary-text">{t.linesAdded}</span>
        </p>
        <p className="flex items-baseline gap-1.5">
          <span className="text-[28px] font-semibold leading-none tracking-[-0.02em] text-danger-red tabular-nums">−<CountUp value={totals.deletions} format={compact} /></span>
          <span className="text-caption text-tertiary-text">{t.linesRemoved}</span>
        </p>
      </div>

      <div ref={wrapRef} className="relative flex flex-1 flex-col" onPointerLeave={() => setActive(null)} role="img" aria-label={t.churnAria}>
        <div className="churn-chart flex min-h-44 flex-1 items-stretch" style={{ gap: barGap }}>
          {series.map((s, i) => (
            <div
              key={bins[i]?.start ?? i}
              className={`churn-col relative flex min-w-0 flex-1 flex-col ${active === i ? 'is-active' : ''}`}
              onPointerEnter={() => {
                setActive(i)
                setWrapWidth(wrapRef.current?.clientWidth ?? 0)
              }}
            >
              <div className="relative flex flex-1 items-end">
                <span
                  className={`churn-bar is-add w-full ${s.additions > max ? 'is-cut' : ''}`}
                  style={{ height: `${Math.min(1, s.additions / max) * 100}%`, animationDelay: `${Math.min(i, 52) * 18}ms` }}
                />
                {s.additions > max && <span className={`churn-cut-label is-add ${i > n / 2 ? 'is-left' : ''}`}>{compact(s.additions)}</span>}
              </div>
              <span className="churn-axis" />
              <div className="relative flex flex-1 items-start">
                <span
                  className={`churn-bar is-del w-full ${s.deletions > max ? 'is-cut' : ''}`}
                  style={{ height: `${Math.min(1, s.deletions / max) * 100}%`, animationDelay: `${Math.min(i, 52) * 18}ms` }}
                />
                {s.deletions > max && <span className={`churn-cut-label is-del ${i > n / 2 ? 'is-left' : ''}`}>{compact(s.deletions)}</span>}
              </div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex justify-between text-meta text-tertiary-text" aria-hidden>
          <span>{bins[0]?.label}</span>
          {bins.length > 2 && <span>{bins[Math.floor(bins.length / 2)]?.label}</span>}
          <span>{bins[bins.length - 1]?.label}</span>
        </div>
        {active !== null && bins[active] && wrapWidth > 0 && (
          <HoverTip x={((active + 0.5) / n) * wrapWidth} y={8}>
            <p className="font-medium text-primary-text">{bins[active].title}</p>
            <p className="tabular-nums">
              <span className="text-diff-add-ink">+{fmt.number(series[active].additions)}</span>{' '}
              <span className="text-danger-red">−{fmt.number(series[active].deletions)}</span>
            </p>
          </HoverTip>
        )}
      </div>
    </div>
  )
}

/* ── Hotspots ──────────────────────────────────────────────────────────── */

export function Hotspots({ items }: { items: FileHotspot[] }): JSX.Element {
  const t = useT().dashboard
  const fmt = useFormatters()
  if (items.length === 0) return <p className="text-caption text-tertiary-text">{t.noHotspots}</p>
  const max = Math.max(1, ...items.map((item) => item.commits))
  return (
    <ol className="flex flex-col gap-3">
      {items.slice(0, 8).map((item, i) => {
        const slash = item.path.lastIndexOf('/')
        const name = slash < 0 ? item.path : item.path.slice(slash + 1)
        const dir = slash < 0 ? '' : item.path.slice(0, slash)
        return (
          <li key={item.path} className="flex min-w-0 flex-col gap-1.5" title={item.path}>
            <div className="flex min-w-0 items-baseline gap-2">
              <span className="max-w-full shrink-0 truncate text-body text-primary-text">{name}</span>
              <span className="min-w-0 flex-1 truncate text-caption text-tertiary-text">{dir}</span>
              <span className="shrink-0 text-caption tabular-nums">
                <span className="text-diff-add-ink">+{fmt.number(item.additions)}</span>{' '}
                <span className="text-danger-red">−{fmt.number(item.deletions)}</span>
              </span>
            </div>
            <div className="flex items-center gap-2.5">
              <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-hover-overlay">
                <div
                  className="hotspot-bar h-full origin-left rounded-full animate-[viz-grow-x_900ms_cubic-bezier(0.16,1,0.3,1)_both]"
                  style={{ width: `${(item.commits / max) * 100}%`, animationDelay: `${i * 60}ms`, opacity: 1 - i * 0.07 }}
                />
              </div>
              <span className="w-24 shrink-0 text-right text-caption text-secondary-text">{t.inCommits(item.commits)}</span>
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/* ── Contribution calendar ─────────────────────────────────────────────── */

const CAL_ROWS = [1, 2, 3, 4, 5, 6, 0]
const CAL_WEEKS = 53

export function ContributionCalendar({ commits, now }: { commits: CommitSummary[]; now: number }): JSX.Element {
  const t = useT().dashboard
  const fmt = useFormatters()

  const { weeks, max, monthMarks } = useMemo(() => {
    const counts = new Map<string, number>()
    for (const c of commits) {
      const time = Date.parse(c.date)
      if (Number.isFinite(time)) counts.set(dayKey(time), (counts.get(dayKey(time)) ?? 0) + 1)
    }
    // The last column is this week; columns start on Monday like the heatmap.
    const today = startOfDay(now)
    const mondayOffset = (new Date(today).getDay() + 6) % 7
    const firstMonday = addDays(today, -mondayOffset - (CAL_WEEKS - 1) * 7)
    const weeks: SkylineDay[][] = []
    const monthMarks: { week: number; month: number }[] = []
    let lastMonth = -1
    let max = 0
    for (let w = 0; w < CAL_WEEKS; w++) {
      const column: SkylineDay[] = []
      for (let d = 0; d < 7; d++) {
        const ts = addDays(firstMonday, w * 7 + d)
        const count = counts.get(dayKey(ts)) ?? 0
        max = Math.max(max, count)
        column.push({ ts, count, future: ts > today })
      }
      const month = new Date(column[0].ts).getMonth()
      if (month !== lastMonth) {
        if (w > 0 || new Date(column[0].ts).getDate() <= 7) monthMarks.push({ week: w, month })
        lastMonth = month
      }
      weeks.push(column)
    }
    return { weeks, max, monthMarks }
  }, [commits, now])

  const months = useMemo(() => monthMarks.map((mark) => ({ week: mark.week, text: t.months[mark.month] })), [monthMarks, t])
  const weekdays = useMemo(() => CAL_ROWS.map((weekday, row) => (row % 2 === 0 ? t.weekdays[weekday] : '')), [t])
  const level = useCallback((count: number): number => (count === 0 || max === 0 ? 0 : Math.min(5, Math.max(1, Math.ceil((count / max) * 5)))), [max])
  const fill = (lvl: number): string => (lvl === 0 ? 'var(--color-coal-raised)' : `var(--viz-seq-${lvl})`)
  const describe = ({ ts, count }: SkylineDay): [string, string] => {
    const date = new Date(ts)
    return [`${fmt.number(count)} ${t.commitCount(count)}`, `${t.weekdaysLong[date.getDay()]}, ${t.day(date.getDate(), t.months[date.getMonth()])}`]
  }

  return (
    <div>
      <CommitSkyline
        weeks={weeks}
        max={max}
        level={level}
        months={months}
        weekdays={weekdays}
        label={t.calendarTitle}
        describe={describe}
      />
      <div className="mt-3 flex items-center justify-end gap-1.5 text-meta text-tertiary-text" aria-hidden>
        {t.less}
        {[0, 1, 2, 3, 4, 5].map((lvl) => (
          <span key={lvl} className="size-2.5 rounded-[2px]" style={{ backgroundColor: fill(lvl) }} />
        ))}
        {t.more}
      </div>
    </div>
  )
}

/* ── Branches ──────────────────────────────────────────────────────────── */

const STALE_AFTER_DAYS = 30

export function BranchList({ branches, now }: { branches: BranchOverview[]; now: number }): JSX.Element {
  const t = useT().dashboard
  const locale = useLocale()
  return (
    <ul className="flex flex-col">
      {branches.slice(0, 8).map((branch) => {
        const stale = !branch.isCurrent && now - Date.parse(branch.date) > STALE_AFTER_DAYS * DAY
        return (
          <li key={branch.name} className={`branch-row flex min-w-0 items-center gap-3 py-2.5 ${stale ? 'is-stale' : ''}`}>
            <span className={`branch-row-icon ${branch.isCurrent ? 'is-current' : ''}`} aria-hidden>
              <GitBranch size={14} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col leading-tight">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-[13px] text-primary-text" title={branch.name}>
                  {branch.name}
                </span>
                {branch.isCurrent && <span className="insight-chip is-blue">{t.current}</span>}
                {stale && <span className="insight-chip">{t.stale}</span>}
              </span>
              <span className="mt-0.5 truncate text-caption text-tertiary-text" title={branch.subject}>
                {branch.subject} · {relativeTime(locale, branch.date, now)}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {branch.gone ? (
                <span className="insight-chip is-red">
                  <CloudOff size={11} aria-hidden /> {t.upstreamGone}
                </span>
              ) : !branch.upstream ? (
                <span className="insight-chip">
                  <Laptop size={11} aria-hidden /> {t.localOnly}
                </span>
              ) : branch.ahead === 0 && branch.behind === 0 ? (
                <span className="insight-chip is-green">
                  <Check size={11} aria-hidden /> {t.inSync}
                </span>
              ) : (
                <>
                  {branch.ahead > 0 && (
                    <span className="insight-chip is-blue tabular-nums" aria-label={t.aheadAria(branch.ahead)}>
                      <ArrowUp size={11} aria-hidden /> {branch.ahead}
                    </span>
                  )}
                  {branch.behind > 0 && (
                    <span className="insight-chip is-orange tabular-nums" aria-label={t.behindAria(branch.behind)}>
                      <ArrowDown size={11} aria-hidden /> {branch.behind}
                    </span>
                  )}
                </>
              )}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/* ── Recent commits ────────────────────────────────────────────────────── */

export const RECENT_COMMITS = 7

export function RecentCommits({
  commits,
  sizes,
  tags,
  photoOf,
  now,
  onOpen
}: {
  commits: CommitSummary[]
  /** Lines changed, for the commits already measured. */
  sizes: CommitSummaryWithStats[]
  tags: TagInfo[]
  photoOf: (email: string) => string | undefined
  now: number
  onOpen: (hash: string) => void
}): JSX.Element {
  const locale = useLocale()
  const authors = useMemo(() => {
    const order = new Map<string, number>()
    for (const c of commits) {
      const key = (c.authorEmail || c.authorName).toLowerCase()
      if (!order.has(key)) order.set(key, order.size)
    }
    return order
  }, [commits])
  const max = Math.max(1, ...sizes.map((c) => c.additions + c.deletions))
  return (
    <ol className="recent-list">
      <HoverGlass />
      <span className="recent-spine" aria-hidden />
      {commits.slice(0, RECENT_COMMITS).map((c, i) => {
        const size = sizes.find((s) => s.hash === c.hash)
        return (
          <li key={c.hash} className="recent-item" style={{ '--order': i } as React.CSSProperties}>
            <button type="button" onClick={() => onOpen(c.hash)} data-glass className="recent-row">
              <AuthorBadge name={c.authorName} slot={authors.get((c.authorEmail || c.authorName).toLowerCase()) ?? 0} photo={photoOf(c.authorEmail)} />
              <span className="flex min-w-0 flex-1 flex-col gap-1 leading-tight">
                <span className="flex min-w-0 items-center gap-2">
                  <span className={`truncate text-body text-primary-text ${i === 0 ? 'font-semibold' : ''}`} title={c.summary}>
                    {c.summary}
                  </span>
                  {tags
                    .filter((tag) => tag.target === c.hash)
                    .slice(0, 1)
                    .map((tag) => (
                      <span key={tag.name} className="insight-chip is-green">
                        <Tag size={11} aria-hidden /> {tag.name}
                      </span>
                    ))}
                </span>
                <span className="flex min-w-0 items-center gap-3 text-caption text-tertiary-text">
                  <span className="min-w-0 flex-1 truncate">
                    {c.authorName} · {relativeTime(locale, c.date, now)} · <span className="font-mono text-meta">{c.shortHash}</span>
                  </span>
                  {/* A merge brings no lines of its own. */}
                  {size && size.files > 0 && <PlusMinus additions={size.additions} deletions={size.deletions} max={max} />}
                </span>
              </span>
            </button>
          </li>
        )
      })}
    </ol>
  )
}
