import { parseGitHubRemote } from '../shared/githubRemote'
import { getRemoteUrlForPolling, readGit, resolveDefaultBranch } from './gitProcess'
import { getRemoteBranchTips } from './githubApi'

// The Start screen used to `git fetch` every recent repository to learn whether
// anything changed — about 1.5 s of network round-trip each. Most of the time
// nothing did. One GraphQL request per GitHub host now says where each
// repository's default branch (and the current branch's upstream) points on the
// server; a repository whose remote-tracking refs already match has nothing to
// fetch, so its local check is the real answer. Whatever cannot be compared
// this way (another host, no sign-in, a failed request) is fetched as before.

interface RefListing {
  /** origin/<branch> → commit, as fetched last time. */
  tracking: Map<string, string>
  /** The current branch's upstream on origin; null without one. */
  upstream: string | null
  /** The upstream lives on another remote, which only a fetch can check. */
  foreignUpstream: boolean
}

const ORIGIN = 'refs/remotes/origin/'

/** `for-each-ref --format=%(refname)%00%(objectname)%00%(upstream)%00%(HEAD) refs/heads refs/remotes/origin` */
export function parseRefListing(stdout: string): RefListing {
  const tracking = new Map<string, string>()
  let upstream: string | null = null
  let foreignUpstream = false
  for (const line of stdout.split('\n')) {
    const [name, id, up, head] = line.replace(/\r$/, '').split('\0')
    if (!name || !id) continue
    if (name.startsWith(ORIGIN)) {
      if (name !== `${ORIGIN}HEAD`) tracking.set(name.slice(ORIGIN.length), id)
    } else if (head === '*' && up) {
      if (up.startsWith(ORIGIN)) upstream = up.slice(ORIGIN.length)
      else foreignUpstream = true
    }
  }
  return { tracking, upstream, foreignUpstream }
}

/** A branch missing on both sides is in sync too: there is nothing to bring. */
export function tipsMatch(branches: string[], tracking: Map<string, string>, remote: Record<string, string | null>): boolean {
  return branches.every((b) => (tracking.get(b) ?? null) === (remote[b] ?? null))
}

type Plan =
  | { path: string; kind: 'skip' | 'fetch' }
  | { path: string; kind: 'compare'; host: string; owner: string; repo: string; branches: string[]; tracking: Map<string, string> }

async function planRepo(path: string): Promise<Plan> {
  try {
    const url = await getRemoteUrlForPolling(path)
    // No remote: there is nothing to fetch.
    if (!url) return { path, kind: 'skip' }
    const remote = parseGitHubRemote(url)
    if (!remote) return { path, kind: 'fetch' }
    const [defaultBranch, listed] = await Promise.all([
      resolveDefaultBranch(path),
      readGit(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)%00%(HEAD)', 'refs/heads', 'refs/remotes/origin'], path)
    ])
    if (!defaultBranch || listed.exitCode !== 0) return { path, kind: 'fetch' }
    const { tracking, upstream, foreignUpstream } = parseRefListing(listed.stdout)
    if (foreignUpstream) return { path, kind: 'fetch' }
    const branches = [...new Set([defaultBranch, ...(upstream ? [upstream] : [])])]
    return { path, kind: 'compare', host: remote.host, owner: remote.owner, repo: remote.repo, branches, tracking }
  } catch {
    return { path, kind: 'fetch' }
  }
}

/** The repositories, of those given, that a `git fetch` could still change. */
export async function reposNeedingFetch(paths: string[]): Promise<string[]> {
  const plans = await Promise.all(paths.map(planRepo))
  const needed = new Set(plans.filter((p) => p.kind === 'fetch').map((p) => p.path))
  const byHost = new Map<string, Extract<Plan, { kind: 'compare' }>[]>()
  for (const plan of plans) {
    if (plan.kind !== 'compare') continue
    byHost.set(plan.host, [...(byHost.get(plan.host) ?? []), plan])
  }
  await Promise.all(
    [...byHost].map(async ([host, group]) => {
      const tips = await getRemoteBranchTips(host, group).catch(() => null)
      group.forEach((plan, i) => {
        const remote = tips?.[i]
        if (!remote || !tipsMatch(plan.branches, plan.tracking, remote)) needed.add(plan.path)
      })
    })
  )
  return paths.filter((p) => needed.has(p))
}
