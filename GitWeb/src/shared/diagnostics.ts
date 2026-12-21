// Environment checks shown in Settings › Diagnóstico. Main runs them and
// returns plain data; the renderer owns every word shown for them.

export type DiagnosticId = 'git' | 'identity' | 'longPaths' | 'safeDirectory' | 'lfs' | 'ssh' | 'credentialHelper' | 'github'

export type DiagnosticStatus = 'ok' | 'warn' | 'error' | 'info'

/** Fixes main knows how to run; the renderer can only name one of these, never send a command. */
export type DiagnosticFixId = 'enableLongPaths' | 'trustRepository'

/** Why a check landed where it did, for the text the renderer picks. */
export type DiagnosticReason =
  | 'ok'
  | 'notFound'
  | 'outdated'
  | 'missingName'
  | 'missingEmail'
  | 'missingBoth'
  | 'disabled'
  | 'dubiousOwnership'
  | 'usedButMissing'
  | 'notInstalled'
  | 'notConfigured'
  | 'notSignedIn'
  | 'tokenInvalid'
  | 'missingRepoScope'
  | 'unreachable'

export interface DiagnosticCheck {
  id: DiagnosticId
  status: DiagnosticStatus
  reason: DiagnosticReason
  /** A value worth showing as-is: a version, a login, a helper name. */
  value: string | null
  fix: { id: DiagnosticFixId; command: string } | null
}

/** Order that reads top-down: the essentials first, the optional integrations after. */
export const DIAGNOSTIC_ORDER: DiagnosticId[] = ['git', 'identity', 'safeDirectory', 'longPaths', 'lfs', 'ssh', 'credentialHelper', 'github']

/** Worst status first, then the fixed order, so problems lead the list. */
export function sortChecks(checks: DiagnosticCheck[]): DiagnosticCheck[] {
  const weight: Record<DiagnosticStatus, number> = { error: 0, warn: 1, info: 2, ok: 3 }
  return [...checks].sort(
    (a, b) => weight[a.status] - weight[b.status] || DIAGNOSTIC_ORDER.indexOf(a.id) - DIAGNOSTIC_ORDER.indexOf(b.id)
  )
}
