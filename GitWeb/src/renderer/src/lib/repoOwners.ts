import { parseRemoteUrl } from '../../../shared/remoteOwner'

/** How the initial screen groups repositories: the user's own folders, or by who owns the remote. */
export type RepoGrouping = 'manual' | 'auto'

const GROUPING_KEY = 'initialRepoGrouping'
const COLLAPSED_KEY = 'initialOwnerCollapsed'

export function loadRepoGrouping(): RepoGrouping {
  return localStorage.getItem(GROUPING_KEY) === 'auto' ? 'auto' : 'manual'
}

export function saveRepoGrouping(grouping: RepoGrouping): void {
  localStorage.setItem(GROUPING_KEY, grouping)
}

/** The owner groups the user folded, by their lowercase key, as the manual folders keep theirs. */
export function loadCollapsedOwners(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]')
    return new Set(Array.isArray(saved) ? saved.filter((key): key is string => typeof key === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveCollapsedOwners(keys: Set<string>): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...keys]))
  } catch {
    // Storage full or refused: the fold still works, it is just not remembered.
  }
}

/**
 * Who owns a repository, from its origin's URL on any host: the account or
 * organization ("CariSoftwareBR"), with the host in front when it is not
 * github.com ("gitlab.com/acme/web"). null when there is no remote or it cannot be read.
 */
export function remoteOwner(url: string | null): string | null {
  const remote = url ? parseRemoteUrl(url) : null
  if (!remote) return null
  // The same server by SSH on its own port, or as www.github.com, is the same owner.
  const host = remote.host.toLowerCase().replace(/:\d+$/, '')
  return host === 'github.com' || host === 'www.github.com' ? remote.owner : `${host}/${remote.owner}`
}

/** A github.com owner from remoteOwner: those, and only those, carry no host. */
export function isGitHubOwner(owner: string): boolean {
  return !owner.includes('/')
}

/**
 * The repositories by owner, owners in alphabetical order and those without one
 * (`null`) last. Inside a group they keep the order they came in. A repository
 * whose owner is not known yet (`undefined`) is left out until it is.
 */
export function groupByOwner<T extends { path: string }>(repos: T[], owners: Record<string, string | null | undefined>): { owner: string | null; repos: T[] }[] {
  const groups = new Map<string, { owner: string | null; repos: T[] }>()
  for (const repo of repos) {
    const known = owners[repo.path]
    if (known === undefined) continue
    const owner = known
    // Owners compare without case, as GitHub does.
    const key = owner?.toLowerCase() ?? ''
    const group = groups.get(key)
    if (group) group.repos.push(repo)
    else groups.set(key, { owner, repos: [repo] })
  }
  return [...groups.values()].sort((a, b) =>
    a.owner === null ? 1 : b.owner === null ? -1 : a.owner.localeCompare(b.owner, undefined, { sensitivity: 'base' })
  )
}
