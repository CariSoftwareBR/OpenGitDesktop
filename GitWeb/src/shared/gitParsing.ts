import type { RebaseAction, RebaseStep } from './git'

const REBASE_ACTIONS: Record<string, RebaseAction> = {
  pick: 'pick',
  p: 'pick',
  keep: 'pick',
  reword: 'reword',
  r: 'reword',
  squash: 'squash',
  s: 'squash',
  fixup: 'fixup',
  f: 'fixup',
  drop: 'drop',
  d: 'drop'
}

/**
 * Reads a plan in git's todo shape, oldest commit first, one per line:
 *   pick a1b2c3d
 *   squash d4e5f6a
 *   reword 9f8e7d6 New message
 * Lines starting with "#" and blank lines are ignored.
 */
export function parseRebasePlan(text: string): RebaseStep[] {
  const steps: RebaseStep[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(\w+)\s+([0-9a-fA-F]{4,64})\b\s*(.*)$/.exec(line)
    if (!match) throw new Error(line)
    const action = REBASE_ACTIONS[match[1].toLowerCase()]
    if (!action) throw new Error(line)
    const rest = match[3].trim()
    steps.push({ hash: match[2].toLowerCase(), action, ...(rest && (action === 'reword' || action === 'squash') ? { message: rest } : {}) })
  }
  return steps
}

export type RebasePlanProblem =
  | { kind: 'unknown'; hash: string }
  | { kind: 'ambiguous'; hash: string }
  | { kind: 'duplicate'; hash: string }
  | { kind: 'missing'; hashes: string[] }
  | { kind: 'squashFirst' }
  | { kind: 'nothingKept' }
  | { kind: 'emptyMessage'; hash: string }

/**
 * Checks a plan against the local commits (oldest first) and expands short
 * hashes to full ones. Every local commit must appear exactly once, so an
 * omission can never silently drop work.
 */
export function validateRebasePlan(
  steps: RebaseStep[],
  localHashes: string[]
): { ok: true; steps: RebaseStep[] } | { ok: false; problem: RebasePlanProblem } {
  const resolved: RebaseStep[] = []
  const seen = new Set<string>()
  for (const step of steps) {
    const matches = localHashes.filter((h) => h.startsWith(step.hash.toLowerCase()))
    if (matches.length === 0) return { ok: false, problem: { kind: 'unknown', hash: step.hash } }
    if (matches.length > 1) return { ok: false, problem: { kind: 'ambiguous', hash: step.hash } }
    const hash = matches[0]
    if (seen.has(hash)) return { ok: false, problem: { kind: 'duplicate', hash: step.hash } }
    seen.add(hash)
    if (step.action === 'reword' && !step.message?.trim()) return { ok: false, problem: { kind: 'emptyMessage', hash: step.hash } }
    resolved.push({ ...step, hash })
  }
  const missing = localHashes.filter((h) => !seen.has(h))
  if (missing.length > 0) return { ok: false, problem: { kind: 'missing', hashes: missing } }
  const kept = resolved.filter((s) => s.action !== 'drop')
  if (kept.length === 0) return { ok: false, problem: { kind: 'nothingKept' } }
  if (kept[0].action === 'squash' || kept[0].action === 'fixup') return { ok: false, problem: { kind: 'squashFirst' } }
  return { ok: true, steps: resolved }
}

/* ── Working-tree stats, branch overview and churn ─────────────────────── */

