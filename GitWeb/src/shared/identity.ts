import type { IdentityProfile } from './generated/IdentityProfile'
import type { RepoIdentity } from './generated/RepoIdentity'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { GithubIdentitySuggestion } from './generated/GithubIdentitySuggestion'
export type { IdentityOverview } from './generated/IdentityOverview'
export type { IdentityProfile } from './generated/IdentityProfile'
export type { RepoIdentity } from './generated/RepoIdentity'

// Git identity profiles: the name and e-mail commits carry, per account.
//
// A profile can be tied to a folder, which the app turns into a Git
// `includeIf "gitdir:<folder>/"` entry in the global config, so every
// repository under that folder (the `pasta › conta` layout that "Organizar por
// conta" creates) commits as that account with no per-repository setup. It can
// also name the account (the owner in the origin remote), which is what the
// Changes view uses to warn when a repository is about to commit as someone else.

export interface GitIdentityValues {
  name: string | null
  email: string | null
}

/** Where the identity a repository commits with comes from. */
export type IdentitySource = RepoIdentity['source']

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+$/

export function isValidEmail(email: string): boolean {
  return EMAIL_RE.test(email.trim())
}

/** Git rejects a name made only of characters it strips (`<`, `>`, newlines). */
export function isValidName(name: string): boolean {
  return /[^\s<>]/.test(name) && !/[<>\n]/.test(name)
}

function sameAccount(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** The profile that belongs to a remote owner (GitHub logins are case-insensitive). */
export function profileForAccount(profiles: IdentityProfile[], owner: string | null): IdentityProfile | null {
  if (!owner) return null
  return profiles.find((p) => p.account && sameAccount(p.account, owner)) ?? null
}

export type IdentityProblem =
  /** Git would refuse the commit. */
  | { kind: 'missing' }
  /** The repository belongs to an account that has a profile, but commits would carry another e-mail. */
  | { kind: 'mismatch'; profile: IdentityProfile }

/**
 * What the commit box should warn about before committing. A mismatch is only
 * claimed when the user said which e-mail an account uses (a profile with that
 * account): without one, any e-mail could be right.
 */
export function identityProblem(repo: RepoIdentity | null, profiles: IdentityProfile[]): IdentityProblem | null {
  if (!repo) return null
  if (!repo.email || !repo.name) return { kind: 'missing' }
  const profile = profileForAccount(profiles, repo.remoteOwner)
  if (profile && profile.email.toLowerCase() !== repo.email.toLowerCase()) return { kind: 'mismatch', profile }
  return null
}

