import { useMemo, type ReactNode } from 'react'
import { GitBranch, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, Layers2 } from 'lucide-react'
import Avatar from './Avatar'
import type { PullRequest } from '../lib/github'
import { useFormatters, useLocale, useT } from '../lib/i18n'
import {
  litPath,
  pullRequestGroup,
  pullRequestParent,
  pullRequestTree,
  railInto,
  type PullRequestLayout,
  type Rail,
  type TreeRow
} from '../lib/pullRequestList'
import { relativeTime } from '../lib/relativeTime'

type PrTone = 'open' | 'draft' | 'merged' | 'closed'

export function prTone(pr: PullRequest): PrTone {
  if (pr.merged) return 'merged'
  if (pr.state === 'closed') return 'closed'
  return pr.draft ? 'draft' : 'open'
}

export function PrStateIcon({ pr, size = 14 }: { pr: PullRequest; size?: number }): JSX.Element {
  const tone = prTone(pr)
  const Icon = tone === 'merged' ? GitMerge : tone === 'closed' ? GitPullRequestClosed : tone === 'draft' ? GitPullRequestDraft : GitPullRequest
  return <Icon size={size} aria-hidden />
}

interface PullRequestListProps {
  layout: PullRequestLayout
  /** The page shown, already in the layout's order. */
  pullRequests: PullRequest[]
  /** Everything the filter brought, for what one pull request says about another. */
  all: PullRequest[]
  owner: string
  login: string
  selected: number | null
  branchPr: PullRequest | null
  /** A wizard mid commit/push/branch creation can't be walked away from. */
  locked: boolean
  onSelect: (number: number) => void
}

function PullRequestList({ layout, pullRequests, all, owner, login, selected, branchPr, locked, onSelect }: PullRequestListProps): JSX.Element {
  const t = useT().pullRequests
  const fmt = useFormatters()
  const locale = useLocale()

  const label = (pr: PullRequest): string => t[prTone(pr)]
  const time = (pr: PullRequest): JSX.Element => (
    <time dateTime={pr.createdAt} title={fmt.dateTime(pr.createdAt)}>
      {relativeTime(locale, pr.createdAt)}
    </time>
  )
  const current = (pr: PullRequest): ReactNode =>
    pr === branchPr && (
      <span className="inline-flex items-center gap-1 text-command-blue">
        <GitBranch size={12} aria-hidden /> {t.currentBranchBadge}
      </span>
    )
  // Only what is out of the ordinary: a stack, or a base that is not the list's usual one.
  const usualBase = useMemo(() => {
    const counts = new Map<string, number>()
    for (const pr of all) counts.set(pr.baseRef, (counts.get(pr.baseRef) ?? 0) + 1)
    return [...counts].sort(([, a], [, b]) => b - a)[0]?.[0]
  }, [all])
  const into = (pr: PullRequest): ReactNode => {
    const parent = pullRequestParent(pr, all, owner)
    if (!parent && pr.baseRef === usualBase) return null
    return (
      <span className="inline-flex min-w-0 items-center gap-1 text-secondary-text">
        <Layers2 size={12} className="shrink-0" aria-hidden />
        <span className="min-w-0 whitespace-normal wrap-anywhere">{t.mergesInto(parent ? `#${parent.number}` : pr.baseRef)}</span>
      </span>
    )
  }

  const row = (pr: PullRequest, content: ReactNode, style?: React.CSSProperties): JSX.Element => (
    <button
      type="button"
      onClick={() => {
        if (!locked) onSelect(pr.number)
      }}
      aria-disabled={locked || undefined}
      aria-current={selected === pr.number || undefined}
      title={`${pr.headRef} → ${pr.baseRef}`}
      data-tooltip-side="right"
      style={style}
      className={`list-row pr-row is-${prTone(pr)} ${selected === pr.number ? 'is-selected' : ''}`}
    >
      {content}
    </button>
  )

  if (layout === 'tree') {
    const rows = pullRequestTree(pullRequests, owner)
    const lit = litPath(rows, selected)
    return (
      <ul>
        {rows.map((item, i) => (
          <TreeItem key={item.pr.number} rows={rows} index={i} lit={lit}>
            {(rails) =>
              row(
                item.pr,
                <>
                  {rails}
                  <span className="pr-row-text">
                    <span className="pr-row-title">{item.pr.title}</span>
                    <span className="pr-row-meta">
                      <span>#{item.pr.number}</span>
                      <span>{item.pr.authorLogin}</span>
                      {time(item.pr)}
                      <span className={prTone(item.pr) === 'open' ? 'sr-only' : 'pr-row-state'}>{label(item.pr)}</span>
                      {item.depth > 0 && <span className="sr-only">{t.mergesInto(item.pr.baseRef)}</span>}
                      {current(item.pr)}
                    </span>
                  </span>
                </>,
                { paddingLeft: 52 + 22 * item.depth }
              )
            }
          </TreeItem>
        ))}
      </ul>
    )
  }

  if (layout === 'grouped') {
    return (
      <ul>
        {pullRequests.map((pr, i) => {
          const group = pullRequestGroup(pr, login)
          const starts = i === 0 || pullRequestGroup(pullRequests[i - 1], login) !== group
          return (
            <li key={pr.number}>
              {starts && (
                <h3 className={`flex items-center gap-2 px-2 pb-1.5 text-caption font-semibold text-secondary-text ${i === 0 ? 'pt-1' : 'pt-3.5'}`}>
                  {t.groups[group]}
                  <span className="count-badge">{all.filter((other) => pullRequestGroup(other, login) === group).length}</span>
                </h3>
              )}
              {row(
                pr,
                <>
                  <span className="pr-row-icon">
                    <PrStateIcon pr={pr} size={16} />
                    <span className="sr-only">{label(pr)}</span>
                  </span>
                  <span className="pr-row-text">
                    <span className="flex items-baseline gap-3">
                      <span className="pr-row-title min-w-0 flex-1">{pr.title}</span>
                      <span className="shrink-0 text-caption text-tertiary-text">{time(pr)}</span>
                    </span>
                    <span className="pr-row-meta">
                      <span>#{pr.number}</span>
                      {pr.authorLogin.toLowerCase() !== login.toLowerCase() && (
                        <span className="inline-flex items-center gap-1.5">
                          <Avatar login={pr.authorLogin} size={16} />
                          {pr.authorLogin}
                        </span>
                      )}
                      {into(pr) ?? <span className="font-mono text-meta whitespace-normal wrap-anywhere text-secondary-text">{pr.headRef}</span>}
                      {current(pr)}
                    </span>
                  </span>
                </>
              )}
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <ul>
      {pullRequests.map((pr) => (
        <li key={pr.number}>
          {row(
            pr,
            <>
              <span className="relative mt-0.5 size-7 shrink-0">
                <Avatar login={pr.authorLogin} size={28} />
                <span className="pr-row-badge">
                  <PrStateIcon pr={pr} size={10} />
                </span>
              </span>
              <span className="pr-row-text">
                <span className="pr-row-title">{pr.title}</span>
                <span className="pr-row-meta">
                  <span>#{pr.number}</span>
                  <span>{pr.authorLogin}</span>
                  {time(pr)}
                  <span className={prTone(pr) === 'open' ? 'sr-only' : 'pr-row-state'}>{label(pr)}</span>
                  {into(pr)}
                  {current(pr)}
                </span>
              </span>
            </>
          )}
        </li>
      ))}
    </ul>
  )
}

/** A row of the tree, with its share of the lines: the ones that go by, its own turn, and its branch going on to the next. */
function TreeItem({
  rows,
  index,
  lit,
  children
}: {
  rows: TreeRow[]
  index: number
  lit: Set<PullRequest>
  children: (rails: JSX.Element) => JSX.Element
}): JSX.Element {
  const { pr, depth, trunk } = rows[index]
  const below = rows.slice(index + 1)
  const line = (rail: Rail, className: string, column: number): ReactNode =>
    rail !== 'none' && <span key={`${className}${column}`} className={`pr-rail ${className} ${rail === 'lit' ? 'is-lit' : ''}`} style={{ left: 13 + 22 * column }} />
  return (
    <li>
      {rows[index - 1]?.trunk !== trunk && (
        <span className="pr-trunk">
          <span className="pr-node" aria-hidden />
          {line(railInto(rows.slice(index), trunk, 0, lit), 'is-from-trunk', 0)}
          {trunk}
        </span>
      )}
      {children(
        <span aria-hidden>
          {Array.from({ length: depth + 1 }, (_, column) => line(railInto(below, trunk, column, lit), 'is-passing', column))}
          {line(lit.has(pr) ? 'lit' : 'rail', 'is-turn', depth)}
          {line(railInto(below, trunk, depth + 1, lit), 'is-from-node', depth + 1)}
          <span className="pr-node" style={{ left: 31 + 22 * depth }} />
        </span>
      )}
    </li>
  )
}

export default PullRequestList
