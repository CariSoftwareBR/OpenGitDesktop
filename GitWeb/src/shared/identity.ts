// Git identity profiles: the name and e-mail commits carry, per account.
//
// A profile can be tied to a folder, which the app turns into a Git
// `includeIf "gitdir:<folder>/"` entry in the global config, so every
// repository under that folder (the `pasta › conta` layout that "Organizar por
// conta" creates) commits as that account with no per-repository setup. It can
// also name the account (the owner in the origin remote), which is what the
// Changes view uses to warn when a repository is about to commit as someone else.

export interface IdentityProfile {
  id: string
  /** Owner of the origin remote this identity belongs to (GitHub login, organization, group). */
  account: string | null
  /** Repositories under this folder use the profile, through includeIf. */
  folder: string | null
  name: string
  email: string
}

export interface GitIdentityValues {
  name: string | null
  email: string | null
}

/** Where the identity a repository commits with comes from. */
export type IdentitySource = 'local' | 'profile' | 'global' | 'other' | 'none'

export interface RepoIdentity {
  name: string | null
  email: string | null
  source: IdentitySource
  /** The profile whose include file supplied the e-mail, when source is 'profile'. */
  profileId: string | null
  /** Owner in the origin remote, if it has one the app can read. */
  remoteOwner: string | null
}

export interface IdentityOverview {
  global: GitIdentityValues
  profiles: IdentityProfile[]
  /** Only when a repository path was given. */
  repo: RepoIdentity | null
}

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

/** What the signed-in GitHub account offers for a profile. */
export interface GithubIdentitySuggestion {
  login: string
  name: string | null
  /** The no-reply address: always available, keeps the real e-mail private. */
  noreply: string
  /** Verified addresses, when the token may read them (scope user:email); otherwise only the public one. */
  emails: string[]
}
