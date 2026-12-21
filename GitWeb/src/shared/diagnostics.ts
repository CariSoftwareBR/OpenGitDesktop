import type { DiagnosticCheck } from './generated/DiagnosticCheck'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { DiagnosticCheck } from './generated/DiagnosticCheck'

// Environment checks shown in Settings › Diagnóstico. Main runs them and
// returns plain data; the renderer owns every word shown for them.

export type DiagnosticId = DiagnosticCheck['id']

export type DiagnosticStatus = DiagnosticCheck['status']

/** Fixes main knows how to run; the renderer can only name one of these, never send a command. */
export type DiagnosticFixId = NonNullable<DiagnosticCheck['fix']>['id']

/** Why a check landed where it did, for the text the renderer picks. */
export type DiagnosticReason = DiagnosticCheck['reason']

/** Order that reads top-down: the essentials first, the optional integrations after. */
export const DIAGNOSTIC_ORDER: DiagnosticId[] = ['git', 'identity', 'safeDirectory', 'longPaths', 'lfs', 'ssh', 'credentialHelper', 'github']

/** Worst status first, then the fixed order, so problems lead the list. */
export function sortChecks(checks: DiagnosticCheck[]): DiagnosticCheck[] {
  const weight: Record<DiagnosticStatus, number> = { error: 0, warn: 1, info: 2, ok: 3 }
  return [...checks].sort(
    (a, b) => weight[a.status] - weight[b.status] || DIAGNOSTIC_ORDER.indexOf(a.id) - DIAGNOSTIC_ORDER.indexOf(b.id)
  )
}
