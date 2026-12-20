import type { LanguagePreference } from './i18n/locales'
import type { SensitiveCheckMode } from './sensitiveFiles'
import type { IdentityProfile } from './identity'
import { DEFAULT_APP_SETTINGS, GITIN_LOOKS, MAX_CLONE_BASE_FOLDERS, MAX_PROTECTED_BRANCHES } from './generated/constants'

// Defined by the Rust backend (src-tauri/src/settings.rs), which applies them too.
export { DEFAULT_APP_SETTINGS, GITIN_LOOKS, MAX_CLONE_BASE_FOLDERS, MAX_PROTECTED_BRANCHES }

/** Manual color-scheme override. `system` follows OS prefers-color-scheme;
 *  high-contrast variants are derived from prefers-contrast at apply time. */
export type ColorSchemePreference = 'system' | 'dark' | 'light'

/** How Gitin, the assistant, looks: dark glass, pearl white with glowing eyes, or white with dark eyes. */
export type GitinLook = (typeof GITIN_LOOKS)[number]

/** A colour as `#rrggbb`, or null when it is not one. */
export function sanitizeHexColor(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null
}

export interface AppSettings {
  lastRepositoryPath: string | null
  // When true, a successful commit is immediately followed by a push (and
  // publishes the branch first if it has no upstream yet) — skips the
  // separate "now push it" step for people who always do both anyway.
  commitAndPush: boolean
  // When true, commits made through the app carry a Co-authored-by trailer
  // crediting OpenGitDesktop — the way users can support the project.
  coAuthorProject: boolean
  // Before each commit (Changes view and AI alike), look for .env files,
  // private keys and provider tokens in what is about to be committed.
  sensitiveCheck: boolean
  // `block` (default) refuses the commit, enforced in main; `warn` asks first.
  sensitiveCheckMode: SensitiveCheckMode
  colorScheme: ColorSchemePreference
  // Interface, main-process messages and AI replies all follow this one
  // language; `system` resolves from the OS preferred-language list.
  language: LanguagePreference
  // Parent folders offered in the clone destination combobox (most recent first).
  cloneBaseFolders: string[]
  lastCloneBaseFolder: string | null
  // When true, clones land in <base folder>/<account>/<repository> instead of
  // directly in the base folder.
  cloneOrganizeByOwner: boolean
  // Name and e-mail per account; a profile with a folder is applied to the
  // repositories below it through includeIf (see main/gitIdentity.ts).
  identityProfiles: IdentityProfile[]
  // Branches the AI assistant may never commit to, push or rewrite, even with
  // approval: it has to create another branch first.
  aiProtectedBranches: string[]
  // Danger-tier AI actions (push, merge, delete branches…) need a second
  // click on the approval card.
  aiConfirmDanger: boolean
  gitinLook: GitinLook
  // The light of Gitin's eyes and glow as #rrggbb; null keeps the app's blue,
  // which follows the theme.
  gitinColor: string | null
  // Gitin's body as #rrggbb; null keeps the look's own (white or dark glass).
  gitinBodyColor: string | null
  // True only on a fresh install, until the welcome screen is finished.
  welcomePending: boolean
}


/** Trimmed, deduplicated (case-sensitive, as Git is), and without names Git would reject outright. */
export function sanitizeBranchList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    // `*` only as the trailing prefix wildcard (see isProtectedBranch).
    if (!name || name.startsWith('-') || /[\s~^:?[\\]/.test(name) || name.slice(0, -1).includes('*') || result.includes(name)) continue
    result.push(name)
  }
  return result.slice(0, MAX_PROTECTED_BRANCHES)
}

/**
 * Whether a branch is on the protected list. A trailing `*` matches a prefix
 * (`release/*`), which is how teams usually name the branches they guard.
 */
export function isProtectedBranch(branch: string | null | undefined, protectedBranches: string[]): boolean {
  if (!branch) return false
  return protectedBranches.some((pattern) =>
    pattern.endsWith('*') ? branch.startsWith(pattern.slice(0, -1)) : branch === pattern
  )
}

/** The trailer the backend adds when the user credits the project (src-tauri/src/git/repo.rs). */
export { PROJECT_CO_AUTHOR_TRAILER } from './generated/constants'
