import type { RemoteInfo } from './generated/RemoteInfo'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { RemoteInfo } from './generated/RemoteInfo'

// Supports:
//   https://github.com/owner/repo.git
//   https://github.enterprise.com/owner/repo
//   git@github.com:owner/repo.git
//   ssh://git@github.com:22/owner/repo.git
export function parseGitHubRemote(url: string): RemoteInfo | null {
  // `[^/@]+` for the host so `https://user:pass@host/o/r` can't be parsed with
  // the credentials glued onto the host — that would key the token store on a
  // host that doesn't exist, and silently break auth.
  const httpsMatch = url.match(/^https?:\/\/(?:[^/@]*@)?([^/@]+)\/([^/]+)\/(.+?)(\.git)?\/?$/)
  const sshMatch = url.match(/^git@([^:]+):([^/]+)\/(.+?)(\.git)?$/)
  // Without the port: it is SSH's, and the host names the API and the saved token.
  const sshUrlMatch = url.match(/^ssh:\/\/(?:[^/@]*@)?([^/@:]+)(?::[0-9]+)?\/([^/]+)\/(.+?)(\.git)?\/?$/)
  const match = httpsMatch || sshMatch || sshUrlMatch
  if (!match) return null

  const [, rawHost, owner, repo] = match
  // They end up in API paths, where `..` climbs out of /repos/{owner}/{repo}
  // even once encoded.
  if (![owner, repo].every((name) => /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..')) return null
  // Hostnames are case-insensitive but the credential key is not, so normalize
  // here: `https://GitHub.com/...` must resolve to the same stored token as
  // `https://github.com/...`.
  try {
    // ssh.github.com: GitHub's SSH over port 443.
    const host = normalizeHost(rawHost === 'ssh.github.com' ? 'github.com' : rawHost)
    return { host, apiBase: apiBaseForHost(host), owner, repo }
  } catch {
    return null
  }
}

// The host is pasted into https://{host}/... with the token attached, so
// `@`, `/`, `\`, `?` or `#` in it would send that token somewhere else.
export function isValidGitHubHost(host: string): boolean {
  return /^[a-z0-9.-]+(:\d+)?$/.test(host.trim().toLowerCase())
}

// A host the user types is checked with a translated message where it comes
// in (githubApi); reaching this throw means a caller skipped that check.
function normalizeHost(host: string): string {
  if (!isValidGitHubHost(host)) throw new Error(`Host do GitHub inválido: "${host}"`)
  return host.trim().toLowerCase()
}

export function apiBaseForHost(host: string): string {
  return normalizeHost(host) === 'github.com' ? 'https://api.github.com' : `https://${normalizeHost(host)}/api/v3`
}

// Key used to persist a GitHub token (PAT or OAuth) via the secure credential
// store — shared so main (git CLI auth injection) and renderer (REST API
// login) always resolve the same secret for a given host.
export function credentialKey(host: string): string {
  return `GitWeb/GitHub/${normalizeHost(host)}`
}

