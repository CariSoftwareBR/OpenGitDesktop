import type { PullRequest } from './github'

/** How the Pull Requests list is drawn: the branches as a tree, one plain list, or split by whose they are. */
export const PULL_REQUEST_LAYOUTS = ['tree', 'plain', 'grouped'] as const
export type PullRequestLayout = (typeof PULL_REQUEST_LAYOUTS)[number]

const STORAGE_KEY = 'pullRequestLayout'

export function loadPullRequestLayout(): PullRequestLayout {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    return PULL_REQUEST_LAYOUTS.find((layout) => layout === saved) ?? 'tree'
  } catch {
    return 'tree'
  }
}

export function savePullRequestLayout(layout: PullRequestLayout): void {
  try {
    localStorage.setItem(STORAGE_KEY, layout)
  } catch {
    // Storage full or refused: the tree stays.
  }
}

/** A pull request in the tree. `depth` 0 leaves the trunk itself, 1 leaves another pull request's branch, and so on. */
export interface TreeRow {
  pr: PullRequest
  depth: number
  /** The branch at the bottom of it all, which is no pull request here. */
  trunk: string
}

/**
 * The open pull request whose branch `pr` merges into, if any. A fork can carry
 * a branch of the same name, so a head reported as someone else's never counts.
 */
export function pullRequestParent(pr: PullRequest, all: PullRequest[], owner: string): PullRequest | null {
  return (
    all.find(
      (other) =>
        other !== pr &&
        other.state === 'open' &&
        other.headRef === pr.baseRef &&
        (!other.headOwner || other.headOwner.toLowerCase() === owner.toLowerCase())
    ) ?? null
  )
}

/** Every pull request under the branch it merges into. A stack goes where its earliest member was in the list. */
export function pullRequestTree(prs: PullRequest[], owner: string): TreeRow[] {
  const parents = new Map(prs.map((pr) => [pr, pullRequestParent(pr, prs, owner)]))
  // Two branches that merge into each other have no trunk: both hang from their base's name.
  const inLoop = (pr: PullRequest): boolean => {
    const seen = new Set<PullRequest>()
    for (let at = parents.get(pr); at && !seen.has(at); at = parents.get(at)) {
      if (at === pr) return true
      seen.add(at)
    }
    return false
  }
  const looped = prs.filter(inLoop)
  for (const pr of looped) parents.set(pr, null)

  const children = new Map<PullRequest | string, PullRequest[]>()
  for (const pr of prs) {
    const into = parents.get(pr) ?? pr.baseRef
    children.set(into, [...(children.get(into) ?? []), pr])
  }
  const rank = (pr: PullRequest): number => Math.min(prs.indexOf(pr), ...(children.get(pr) ?? []).map(rank))
  const walk = (into: PullRequest | string, depth: number, trunk: string): TreeRow[] =>
    [...(children.get(into) ?? [])]
      .sort((a, b) => rank(a) - rank(b))
      .flatMap((pr) => [{ pr, depth, trunk }, ...walk(pr, depth + 1, trunk)])

  const trunks = [...children.keys()].filter((key) => typeof key === 'string')
  const first = (trunk: string): number => Math.min(...(children.get(trunk) ?? []).map(rank))
  return trunks.sort((a, b) => first(a) - first(b)).flatMap((trunk) => walk(trunk, 0, trunk))
}

export type Rail = 'none' | 'rail' | 'lit'

/**
 * Whether the line in the column of `depth` goes on into the rows `below`, down
 * to the next ones of that depth; lit when it leads to a chosen one.
 */
export function railInto(below: TreeRow[], trunk: string, depth: number, lit: Set<PullRequest>): Rail {
  let rail: Rail = 'none'
  for (const row of below) {
    if (row.trunk !== trunk || row.depth < depth) break
    if (row.depth !== depth) continue
    if (lit.has(row.pr)) return 'lit'
    rail = 'rail'
  }
  return rail
}

/** The chosen pull request and the ones between it and the trunk. */
export function litPath(rows: TreeRow[], selected: number | null): Set<PullRequest> {
  const lit = new Set<PullRequest>()
  let i = rows.findIndex((row) => row.pr.number === selected)
  for (let depth = rows[i]?.depth ?? -1; depth >= 0; depth--) {
    while (rows[i].depth !== depth) i--
    lit.add(rows[i].pr)
  }
  return lit
}

export const PULL_REQUEST_GROUPS = ['mine', 'others', 'drafts', 'merged', 'closed'] as const
export type PullRequestGroup = (typeof PULL_REQUEST_GROUPS)[number]

export function pullRequestGroup(pr: PullRequest, login: string): PullRequestGroup {
  if (pr.merged) return 'merged'
  if (pr.state === 'closed') return 'closed'
  if (pr.draft) return 'drafts'
  return pr.authorLogin.toLowerCase() === login.toLowerCase() ? 'mine' : 'others'
}

/** The order the list is read (and paged) in. */
export function arrangePullRequests(prs: PullRequest[], layout: PullRequestLayout, owner: string, login: string): PullRequest[] {
  if (layout === 'tree') return pullRequestTree(prs, owner).map((row) => row.pr)
  if (layout === 'grouped') return PULL_REQUEST_GROUPS.flatMap((group) => prs.filter((pr) => pullRequestGroup(pr, login) === group))
  return prs
}
