import { parseGitHubRemote } from '../../../shared/githubRemote'

/** How the initial screen groups repositories: the user's own folders, or by who owns the remote. */
export type RepoGrouping = 'manual' | 'auto'

const GROUPING_KEY = 'initialRepoGrouping'

export function loadRepoGrouping(): RepoGrouping {
  return localStorage.getItem(GROUPING_KEY) === 'auto' ? 'auto' : 'manual'
}

export function saveRepoGrouping(grouping: RepoGrouping): void {
  localStorage.setItem(GROUPING_KEY, grouping)
}

/**
 * Who owns a repository, from its origin's URL: the account or organization
 * ("CariSoftwareBR"), with the host in front when it is not github.com
 * ("gitlab.com/acme"). null when there is no remote or it cannot be read.
 */
export function remoteOwner(url: string | null): string | null {
  const remote = url ? parseGitHubRemote(url.trim()) : null
  if (!remote) return null
  return remote.host === 'github.com' ? remote.owner : `${remote.host}/${remote.owner}`
}

/**
 * The repositories by owner, owners in alphabetical order and those without one
 * (`null`) last. Inside a group they keep the order they came in.
 */
export function groupByOwner<T extends { path: string }>(repos: T[], owners: Record<string, string | null | undefined>): { owner: string | null; repos: T[] }[] {
  const groups = new Map<string, { owner: string | null; repos: T[] }>()
  for (const repo of repos) {
    const owner = owners[repo.path] ?? null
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
