import { useCallback, useEffect, useState } from 'react'
import { usePullRequestStore } from '../store/pullRequestStore'

/** Photo by lowercase e-mail, per GitHub repository: kept while the app is open, so coming back shows them at once. */
const known = new Map<string, Map<string, string>>()

/**
 * The GitHub photo behind the e-mail of a commit's author, for the open
 * repository. Undefined without a sign-in, offline, or when the e-mail
 * belongs to no account: the caller shows initials then. `trigger` asks again.
 */
export function useAuthorPhotos(trigger: unknown): (email: string) => string | undefined {
  const remote = usePullRequestStore((s) => s.remote)
  const login = usePullRequestStore((s) => s.user?.login)
  const key = remote ? `${remote.host}/${remote.owner}/${remote.repo}` : ''
  const [, setLanded] = useState(0)
  useEffect(() => {
    if (!remote || !login || !trigger) return
    window.api.github
      .getCommitAuthors(remote.host, remote.owner, remote.repo)
      .then((authors) => {
        known.set(key, new Map(authors.map((author) => [author.email, author.avatarUrl])))
        setLanded((n) => n + 1)
      })
      .catch(() => undefined)
  }, [remote, login, key, trigger])
  return useCallback((email) => known.get(key)?.get(email.toLowerCase()), [key])
}
